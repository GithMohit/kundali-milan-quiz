const crypto = require('crypto');

// Default admin credentials (override via Netlify Environment Variables: ADMIN_USERNAME, ADMIN_PASSWORD)
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'kundali@2026';

// Optional GitHub repository persistence config (for committing updates to kundali_milan_mcqs.json in git)
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || ''; // format: "owner/repo"
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const QUESTIONS_FILE_PATH = process.env.QUESTIONS_FILE_PATH || 'kundali_milan_mcqs.json';

function isAuthorized(username, password) {
  if (!username || !password) return false;
  const uMatch = String(username) === String(ADMIN_USERNAME);
  const pBuf = Buffer.from(String(password));
  const eBuf = Buffer.from(String(ADMIN_PASSWORD));
  if (pBuf.length !== eBuf.length) return false;
  return uMatch && crypto.timingSafeEqual(pBuf, eBuf);
}

async function fetchGithubFile() {
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(QUESTIONS_FILE_PATH)}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
  const res = await fetch(apiUrl, {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'kundali-milan-quiz-netlify-fn'
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub GET failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  const decoded = Buffer.from(data.content, 'base64').toString('utf8');
  return {
    json: JSON.parse(decoded),
    sha: data.sha
  };
}

async function putGithubFile(jsonObj, sha, commitMessage) {
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(QUESTIONS_FILE_PATH)}`;
  const encodedContent = Buffer.from(JSON.stringify(jsonObj, null, 2), 'utf8').toString('base64');
  const res = await fetch(apiUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'kundali-milan-quiz-netlify-fn'
    },
    body: JSON.stringify({
      message: commitMessage,
      content: encodedContent,
      sha,
      branch: GITHUB_BRANCH
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub PUT failed (${res.status}): ${errText}`);
  }
  return await res.json();
}

function normalizeDataset(questionsArray, title = 'कुण्डली मिलान (अष्टकूट विचार) - MCQ बैंक') {
  const normalized = questionsArray.map((q, idx) => {
    const opts = {
      A: String(q.options?.A ?? '').trim(),
      B: String(q.options?.B ?? '').trim(),
      C: String(q.options?.C ?? '').trim(),
      D: String(q.options?.D ?? '').trim()
    };
    const corrOpt = ['A', 'B', 'C', 'D'].includes(String(q.correct_option || '').toUpperCase())
      ? String(q.correct_option).toUpperCase()
      : 'A';
    return {
      id: idx + 1,
      chapter: String(q.chapter || 'अध्याय-अन्य: विविध प्रश्न').trim(),
      question: String(q.question || '').trim(),
      options: opts,
      correct_option: corrOpt,
      correct_answer: opts[corrOpt]
    };
  });

  const chapters = Array.from(new Set(normalized.map(q => q.chapter)));
  return {
    metadata: {
      title,
      total_questions: normalized.length,
      updated_at: new Date().toISOString(),
      chapters
    },
    questions: normalized
  };
}

function applyMutation(currentData, action, payload) {
  let list = Array.isArray(currentData?.questions) ? [...currentData.questions] : [];
  const title = currentData?.metadata?.title || 'कुण्डली मिलान (अष्टकूट विचार) - MCQ बैंक';

  if (action === 'add' || action === 'create') {
    const incoming = Array.isArray(payload?.questions) ? payload.questions : [payload];
    list = [...list, ...incoming];
  } else if (action === 'upload' || action === 'import') {
    const incoming = Array.isArray(payload?.questions) ? payload.questions : [];
    const existingSet = new Set(list.map(q => String(q.question || '').trim().toLowerCase()));
    incoming.forEach(item => {
      const qText = String(item?.question || '').trim();
      if (qText && !existingSet.has(qText.toLowerCase())) {
        existingSet.add(qText.toLowerCase());
        list.push(item);
      }
    });
  } else if (action === 'update' || action === 'edit') {
    const targetId = Number(payload?.id);
    const updatedQ = payload?.questionData || payload;
    list = list.map(q => (Number(q.id) === targetId ? { ...q, ...updatedQ, id: targetId } : q));
  } else if (action === 'delete' || action === 'remove') {
    const targetId = Number(payload?.id);
    list = list.filter(q => Number(q.id) !== targetId);
  } else if (action === 'replace_all') {
    list = Array.isArray(payload?.questions) ? payload.questions : list;
  } else {
    throw new Error(`Unsupported action: ${action}`);
  }

  return normalizeDataset(list, title);
}

exports.handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  try {
    if (event.httpMethod === 'GET') {
      if (GITHUB_TOKEN && GITHUB_REPO) {
        const gh = await fetchGithubFile();
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            ok: true,
            source: 'github',
            data: gh.json
          })
        };
      }
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          source: 'client-fallback',
          message: 'Configure GITHUB_TOKEN and GITHUB_REPO env vars on Netlify to persist directly to kundali_milan_mcqs.json in your repo.'
        })
      };
    }

    if (!['POST', 'PUT', 'DELETE'].includes(event.httpMethod)) {
      return {
        statusCode: 405,
        headers,
        body: JSON.stringify({ ok: false, error: 'Method Not Allowed' })
      };
    }

    const body = JSON.parse(event.body || '{}');
    const { username, password, action, payload, dataset } = body;

    if (!isAuthorized(username, password)) {
      return {
        statusCode: 401,
        headers,
        body: JSON.stringify({ ok: false, error: 'Invalid admin username or password.' })
      };
    }

    const effectiveAction = action || (event.httpMethod === 'PUT' ? 'update' : event.httpMethod === 'DELETE' ? 'delete' : 'add');

    if (GITHUB_TOKEN && GITHUB_REPO) {
      const gh = await fetchGithubFile();
      const baseDataset = gh.json?.questions?.length ? gh.json : dataset;
      const updatedDataset = applyMutation(baseDataset, effectiveAction, payload);
      await putGithubFile(
        updatedDataset,
        gh.sha,
        `Quiz Admin (${username}): ${effectiveAction} (${updatedDataset.questions.length} total MCQs)`
      );

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          persisted: true,
          target: `github:${GITHUB_REPO}/${QUESTIONS_FILE_PATH}`,
          data: updatedDataset
        })
      };
    }

    // Authenticated but GitHub env vars are not configured yet on Netlify
    const updatedPreview = dataset ? applyMutation(dataset, effectiveAction, payload) : null;
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ok: true,
        persisted: false,
        target: 'client-state-and-download',
        message: 'Authenticated! Set GITHUB_TOKEN and GITHUB_REPO in Netlify Environment Variables to commit changes directly to kundali_milan_mcqs.json, or download the updated JSON anytime.',
        data: updatedPreview
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ ok: false, error: err.message || 'Server error' })
    };
  }
};