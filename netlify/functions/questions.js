const fetch = globalThis.fetch;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
};

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

function encodeRepoPath(filePath) {
  return String(filePath || 'kundali_milan_mcqs.json')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function normalizeQuestions(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((q) => q && typeof q.question === 'string' && q.question.trim().length > 0)
    .map((q, idx) => {
      const opts = q.options || {};
      const normalizedOpts = {
        A: String(opts.A ?? ''),
        B: String(opts.B ?? ''),
        C: String(opts.C ?? ''),
        D: String(opts.D ?? ''),
      };
      const correctOpt = ['A', 'B', 'C', 'D'].includes(String(q.correct_option || '').toUpperCase())
        ? String(q.correct_option).toUpperCase()
        : 'A';
      return {
        id: idx + 1,
        chapter: String(q.chapter || 'अन्य (General)').trim() || 'अन्य (General)',
        source_file: String(q.source_file || 'admin_sync'),
        original_q_no: Number.isFinite(Number(q.original_q_no)) ? Number(q.original_q_no) : idx + 1,
        question: String(q.question).trim(),
        options: normalizedOpts,
        correct_option: correctOpt,
        correct_answer: String(q.correct_answer || normalizedOpts[correctOpt] || ''),
        answer_source: String(q.answer_source || 'explicit'),
      };
    });
}

function buildPayloadFromQuestions(questions, existingMeta = {}) {
  const normalized = normalizeQuestions(questions);
  const chapters = [];
  const seen = new Set();
  for (const q of normalized) {
    if (!seen.has(q.chapter)) {
      seen.add(q.chapter);
      chapters.push(q.chapter);
    }
  }
  return {
    metadata: {
      title: existingMeta.title || 'कुण्डली मिलान (अष्टकूट विचार) - MCQ बैंक',
      total_questions: normalized.length,
      total_files_processed: existingMeta.total_files_processed || 9,
      chapters,
      schema_version: existingMeta.schema_version || '1.0',
      updated_at: new Date().toISOString(),
    },
    questions: normalized,
  };
}

async function getFileFromGitHub({ token, repo, branch, filePath }) {
  const encodedPath = encodeRepoPath(filePath);
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Kundali-Milan-Quiz-Netlify-Fn',
    },
  });

  if (res.status === 404) {
    return { exists: false, sha: null, data: buildPayloadFromQuestions([]) };
  }

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`GitHub GET failed (${res.status}): ${errText}`);
    err.statusCode = res.status;
    throw err;
  }

  const json = await res.json();
  const decoded = Buffer.from(json.content || '', 'base64').toString('utf8');
  const parsed = JSON.parse(decoded);
  const list = Array.isArray(parsed) ? parsed : parsed.questions || [];
  const meta = Array.isArray(parsed) ? {} : parsed.metadata || {};

  return {
    exists: true,
    sha: json.sha,
    data: buildPayloadFromQuestions(list, meta),
  };
}

async function putFileToGitHub({ token, repo, branch, filePath, payloadObj, sha, message }) {
  const encodedPath = encodeRepoPath(filePath);
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;
  const contentBase64 = Buffer.from(JSON.stringify(payloadObj, null, 2), 'utf8').toString('base64');

  const body = {
    message,
    content: contentBase64,
    branch,
  };
  if (sha) {
    body.sha = sha;
  }

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'Kundali-Milan-Quiz-Netlify-Fn',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`GitHub PUT failed (${res.status}): ${errText}`);
    err.statusCode = res.status;
    throw err;
  }

  return res.json();
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return jsonResponse(200, { ok: true });
  }

  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || 'main';
  const filePath = process.env.GITHUB_FILE_PATH || 'kundali_milan_mcqs.json';
  const expectedUser = process.env.ADMIN_USERNAME;
  const expectedPass = process.env.ADMIN_PASSWORD;

  if (event.httpMethod === 'GET') {
    if (!token || !repo) {
      return jsonResponse(200, {
        ok: false,
        fallbackToStatic: true,
        error: 'GITHUB_TOKEN or GITHUB_REPO not configured; use static JSON fallback.',
      });
    }
    try {
      const current = await getFileFromGitHub({ token, repo, branch, filePath });
      return jsonResponse(200, {
        ok: true,
        metadata: current.data.metadata,
        questions: current.data.questions,
      });
    } catch (err) {
      return jsonResponse(err.statusCode || 500, {
        ok: false,
        error: err.message || 'Failed to read questions from GitHub.',
      });
    }
  }

  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { ok: false, error: 'Method not allowed' });
  }

  if (!expectedUser || !expectedPass) {
    return jsonResponse(500, {
      ok: false,
      error: 'Server admin credentials (ADMIN_USERNAME / ADMIN_PASSWORD) are not set in Netlify environment variables.',
    });
  }

  if (!token || !repo) {
    return jsonResponse(500, {
      ok: false,
      error: 'Server GitHub settings (GITHUB_TOKEN / GITHUB_REPO) are not set in Netlify environment variables.',
    });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return jsonResponse(400, { ok: false, error: 'Invalid JSON request body.' });
  }

  const { username, password, action } = body;
  if (String(username || '').trim() !== expectedUser || String(password || '') !== expectedPass) {
    return jsonResponse(401, { ok: false, error: 'Invalid admin username or password.' });
  }

  if (action === 'verify') {
    return jsonResponse(200, { ok: true, message: 'Authenticated successfully.' });
  }

  try {
    const current = await getFileFromGitHub({ token, repo, branch, filePath });
    let updatedQuestions = [...current.data.questions];

    if (action === 'add') {
      const incoming = Array.isArray(body.questions) ? body.questions : body.question ? [body.question] : [];
      if (incoming.length === 0) {
        return jsonResponse(400, { ok: false, error: 'No valid questions provided to add.' });
      }
      updatedQuestions = [...updatedQuestions, ...incoming];
    } else if (action === 'update') {
      const targetId = Number(body.id);
      const qData = body.question;
      if (!Number.isFinite(targetId) || !qData) {
        return jsonResponse(400, { ok: false, error: 'Missing question id or data for update.' });
      }
      const idx = updatedQuestions.findIndex((item) => Number(item.id) === targetId);
      if (idx === -1) {
        return jsonResponse(404, { ok: false, error: `Question with id ${targetId} not found.` });
      }
      updatedQuestions[idx] = { ...updatedQuestions[idx], ...qData, id: targetId };
    } else if (action === 'delete') {
      const targetId = Number(body.id);
      if (!Number.isFinite(targetId)) {
        return jsonResponse(400, { ok: false, error: 'Missing question id for delete.' });
      }
      const beforeLen = updatedQuestions.length;
      updatedQuestions = updatedQuestions.filter((item) => Number(item.id) !== targetId);
      if (updatedQuestions.length === beforeLen) {
        return jsonResponse(404, { ok: false, error: `Question with id ${targetId} not found.` });
      }
    } else if (action === 'replace_all') {
      if (!Array.isArray(body.questions)) {
        return jsonResponse(400, { ok: false, error: 'Questions array is required for replace_all.' });
      }
      updatedQuestions = body.questions;
    } else {
      return jsonResponse(400, { ok: false, error: `Unsupported action: ${action}` });
    }

    const nextPayload = buildPayloadFromQuestions(updatedQuestions, current.data.metadata);
    const commitMsg = `Quiz MCQ update (${action}) - ${nextPayload.metadata.total_questions} questions`;

    const ghResult = await putFileToGitHub({
      token,
      repo,
      branch,
      filePath,
      payloadObj: nextPayload,
      sha: current.sha,
      message: commitMsg,
    });

    return jsonResponse(200, {
      ok: true,
      message: `Saved ${nextPayload.metadata.total_questions} questions to ${filePath}.`,
      commitSha: ghResult?.commit?.sha || null,
      metadata: nextPayload.metadata,
      questions: nextPayload.questions,
    });
  } catch (err) {
    return jsonResponse(err.statusCode || 500, {
      ok: false,
      error: err.message || 'Failed to update questions in GitHub.',
    });
  }
};
