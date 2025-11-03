// server.js
require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const puppeteer = require('puppeteer');
const fetch = require('node-fetch');
const pdfParse = require('pdf-parse');

const app = express();
app.use(bodyParser.json({ limit: '2mb' })); // payloads under 1MB required, but allow some room

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET; // secret you provided in the Google Form
const EMAIL = process.env.EMAIL || 'you@example.com';
const USER_AGENT = process.env.USER_AGENT || 'quiz-solver-bot/1.0';

// Utility: safe JSON extraction from text
function extractJsonFromText(text) {
  // Try to find the first large JSON object in text (balanced braces)
  const start = text.indexOf('{');
  if (start === -1) return null;
  // Find matching closing brace by scanning
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}') depth--;
    if (depth === 0) {
      const candidate = text.slice(start, i + 1);
      try {
        const parsed = JSON.parse(candidate);
        return parsed;
      } catch (e) {
        // continue searching for next '{'
        const nextStart = text.indexOf('{', start + 1);
        if (nextStart === -1) break;
        return extractJsonFromText(text.slice(nextStart));
      }
    }
  }
  return null;
}

// Utility: attempt to find base64 inside atob call or inline base64 block
function extractBase64FromText(text) {
  // look for atob(`...`) or atob("...") or a long base64-like chunk
  const atobRe = /atob\s*\(\s*`([^`]+)`\s*\)/i;
  const m1 = text.match(atobRe);
  if (m1 && m1[1]) return m1[1].replace(/\s+/g, '');
  const atobRe2 = /atob\s*\(\s*"([^"]+)"\s*\)/i;
  const m2 = text.match(atobRe2);
  if (m2 && m2[1]) return m2[1].replace(/\s+/g, '');
  // fallback: find long base64-like sequence (>= 200 chars)
  const longBase64 = text.match(/([A-Za-z0-9+/=]{200,})/);
  if (longBase64) return longBase64[1];
  return null;
}

// Utility: best-effort parse numbers from table-like text
function parseAndSumValueColumn(text) {
  // Attempt to locate a "value" column and sum numbers below it.
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // find header line that contains 'value' (case-insensitive)
  let idx = -1;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    if (/value/i.test(lines[i])) {
      idx = i;
      break;
    }
  }
  // If not found, try any header line
  if (idx === -1) {
    for (let i = 0; i < Math.min(lines.length, 10); i++) {
      if (lines[i].split(/\s+/).length > 1 && /\d/.test(lines[i+1] || '')) {
        idx = i;
        break;
      }
    }
  }
  let sum = 0;
  if (idx !== -1) {
    // determine column index of 'value'
    const headerCols = lines[idx].split(/\s+/);
    const valueCol = headerCols.findIndex(h => /value/i.test(h));
    if (valueCol === -1) {
      // fallback: try to interpret the last column as value
      for (let i = idx+1; i < Math.min(lines.length, idx+200); i++) {
        const cols = lines[i].split(/\s+/);
        // pick last numeric column and sum
        let found = false;
        for (let j = cols.length - 1; j >= 0; j--) {
          const n = Number(cols[j].replace(/[,£$]/g, ''));
          if (!Number.isNaN(n)) {
            sum += n;
            found = true;
            break;
          }
        }
        if (!found) {
          // stop when no numeric row appears
          break;
        }
      }
    } else {
      // sum that column
      for (let i = idx+1; i < Math.min(lines.length, idx+200); i++) {
        const cols = lines[i].split(/\s+/);
        if (cols.length <= valueCol) break;
        const n = Number(cols[valueCol].replace(/[,£$]/g, ''));
        if (!Number.isNaN(n)) sum += n;
        else break;
      }
    }
  } else {
    // fallback: sum all numbers in the text (best-effort)
    const nums = text.match(/-?\d[\d,.\s]*\d/g);
    if (nums) {
      for (const s of nums) {
        const n = Number(s.replace(/[,£$\s]/g, ''));
        if (!Number.isNaN(n)) sum += n;
      }
    } else {
      return null;
    }
  }
  return sum;
}

async function fetchPdfTextBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Failed to fetch PDF ${res.status}`);
  const buffer = await res.buffer();
  const parsed = await pdfParse(buffer);
  return parsed.text;
}

// Main webhook:
app.post('/', async (req, res) => {
  // verify content-type & body parsing: bodyParser will already return 400 on invalid JSON
  if (!req.is('application/json')) {
    return res.status(400).json({ error: 'invalid content-type or invalid JSON' });
  }

  const payload = req.body;
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'invalid JSON payload' });
  }

  // secret check
  if (!payload.secret || payload.secret !== SECRET) {
    return res.status(403).json({ error: 'invalid secret' });
  }

  // Respond HTTP 200 JSON to say we accepted the request; per your spec we must:
  // "Respond with HTTP 200 JSON response if the secret matches." We'll still process and return details.
  // But we will also perform the quiz solving within this request (no background tasks).
  try {
    const quizUrl = payload.url;
    if (!quizUrl) {
      return res.status(200).json({ status: 'ok', note: 'secret valid but no url provided' });
    }

    // Launch Puppeteer and render page
    const browser = await puppeteer.launch({
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    // increase timeout generously but within reasonable limits
    await page.setDefaultNavigationTimeout(90 * 1000);

    await page.goto(quizUrl, { waitUntil: 'networkidle2' });

    // Let page run any asynchronous JS for a short moment
    //#await page.waitForTimeout(500);
	//await new Promise(resolve => setTimeout(resolve, 500));
	await new Promise(r => setTimeout(r, 500));

    // Capture page content and helpful nodes
    const pageResult = await page.evaluate(() => {
      const out = {};
      out.title = document.title;
      out.bodyText = document.body ? document.body.innerText : '';
      out.html = document.documentElement ? document.documentElement.innerHTML : '';
      const pre = document.querySelector('pre');
      out.pre = pre ? pre.innerText : null;
      const resultEl = document.querySelector('#result');
      out.resultHtml = resultEl ? resultEl.innerHTML : null;
      out.links = Array.from(document.querySelectorAll('a[href]')).map(a => ({ href: a.href, text: a.innerText }));
      return out;
    });

    // Try several ways to extract JSON or answer
    let extractedJson = null;
    let extractedAnswer = null;
    let submitUrl = null;

    // 1) If page has <pre> with JSON, parse it
    if (pageResult.pre) {
      try {
        const j = JSON.parse(pageResult.pre);
        extractedJson = j;
      } catch (e) {
        // try extracting JSON substring
        const j2 = extractJsonFromText(pageResult.pre);
        if (j2) extractedJson = j2;
      }
    }

    // 2) If #result contains HTML that came from atob or base64-coded content, attempt decode
    if (!extractedJson && pageResult.resultHtml) {
      // resultHtml may already be decoded by browser if script ran, so check text
      const txt = pageResult.resultHtml;
      const maybeJson = extractJsonFromText(txt);
      if (maybeJson) extractedJson = maybeJson;
      else {
        // attempt to find base64 chunk in original html
        // evaluate original page HTML for atob base64 text
        const rawHtml = pageResult.html || '';
        const b64 = (rawHtml && rawHtml.length) ? (function findB64() {
          // look for base64 inside atob constructs or long sequences
          const atobMatch = rawHtml.match(/atob\s*\(\s*`([^`]+)`\s*\)/);
          if (atobMatch) return atobMatch[1];
          const m2 = rawHtml.match(/atob\s*\(\s*"([^"]+)"\s*\)/);
          if (m2) return m2[1];
          const seq = rawHtml.match(/([A-Za-z0-9+/=]{100,})/);
          if (seq) return seq[1];
          return null;
        })() : null;

        if (b64) {
          try {
            const decoded = Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8');
            const j3 = extractJsonFromText(decoded);
            if (j3) extractedJson = j3;
          } catch (e) {
            // ignore decode errors
          }
        }
      }
    }

    // 3) If we already have extractedJson, look for submit url or answer
    if (extractedJson) {
      if (extractedJson.url) submitUrl = extractedJson.url;
      if (extractedJson.answer !== undefined) extractedAnswer = extractedJson.answer;
    }

    // 4) If submission url not in JSON, search links for a likely submit endpoint (pattern: /submit)
    if (!submitUrl && pageResult.links && pageResult.links.length) {
      for (const l of pageResult.links) {
        if (/submit|answer|response|quiz|result/i.test(l.href)) {
          submitUrl = l.href;
          break;
        }
      }
      // fallback: look for any absolute URL that contains '/submit'
      if (!submitUrl) {
        const anySubmit = pageResult.links.find(l => /\/submit/i.test(l.href));
        if (anySubmit) submitUrl = anySubmit.href;
      }
    }

    // 5) If we still have no submitUrl, look in page text for a URL-like string
    if (!submitUrl) {
      const urlMatch = (pageResult.bodyText || '').match(/https?:\/\/[^\s'"]+/);
      if (urlMatch) submitUrl = urlMatch[0];
    }

    // 6) If no answer extracted yet, but the JSON contains a "url" pointing to a data file (e.g., PDF), attempt to fetch and compute simple aggregates
    if (extractedAnswer === null && extractedJson && extractedJson.url && /\.(pdf|CSV|csv|xlsx|xls)$/i.test(extractedJson.url)) {
      const fileUrl = extractedJson.url;
      try {
        if (/\.pdf$/i.test(fileUrl)) {
          const pdfText = await fetchPdfTextBuffer(fileUrl);
          const sum = parseAndSumValueColumn(pdfText);
          if (sum !== null) {
            extractedAnswer = sum;
          }
        } else {
          // handle CSV-ish
          const r = await fetch(fileUrl, { headers: { 'User-Agent': USER_AGENT } });
          const txt = await r.text();
          // try to parse CSV and sum column named 'value'
          const lines = txt.split(/\r?\n/).filter(Boolean);
          if (lines.length) {
            const header = lines[0].split(/,|\t/).map(h => h.trim().replace(/^"|"$/g, ''));
            const valIdx = header.findIndex(h => /value/i.test(h));
            if (valIdx !== -1) {
              let sum = 0;
              for (let i = 1; i < lines.length; i++) {
                const cols = lines[i].split(/,|\t/).map(c => c.trim().replace(/^"|"$/g, ''));
                const n = Number(cols[valIdx].replace(/[,£$]/g, ''));
                if (!Number.isNaN(n)) sum += n;
              }
              extractedAnswer = sum;
            } else {
              // fallback: sum all numeric tokens
              let sum = 0;
              for (const line of lines.slice(1)) {
                const nums = line.match(/-?\d[\d,.\s]*\d/g);
                if (nums) for (const s of nums) {
                  const n = Number(s.replace(/[,£$\s]/g, ''));
                  if (!Number.isNaN(n)) sum += n;
                }
              }
              extractedAnswer = sum;
            }
          }
        }
      } catch (e) {
        // non-fatal: we continue to other heuristics
        console.warn('file-processing failed', e.message);
      }
    }

    // 7) General fallback: try to parse numbers from visible text and sum if question asks for sum
    if (extractedAnswer === null) {
      // heuristics: if body asks "What is the sum" then sum digits
      if (/sum/i.test(pageResult.bodyText || '') || /sum/i.test(pageResult.pre || '')) {
        const sum = parseAndSumValueColumn(pageResult.bodyText || '');
        if (sum !== null) extractedAnswer = sum;
      }
    }

    // 8) If still unknown: if page included an inline suggested payload (like the sample's JSON), use that
    if (extractedAnswer === null && extractedJson && extractedJson.answer !== undefined) {
      extractedAnswer = extractedJson.answer;
    }

    // 9) As final fallback, set answer to null (we will submit a minimal attempt: empty string)
    if (extractedAnswer === null) {
      extractedAnswer = '';
    }

    // Build the submission payload:
    const submitPayload = {
      email: EMAIL,
      secret: SECRET,
      url: quizUrl,
      answer: extractedAnswer
    };

    // If a submitUrl is found, post the answer
    let submitResponse = null;
    if (submitUrl) {
      try {
        const postRes = await fetch(submitUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
          body: JSON.stringify(submitPayload),
        });
        const text = await postRes.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
        submitResponse = { status: postRes.status, body: json };
      } catch (e) {
        submitResponse = { error: 'failed to post', message: e.message };
      }
    } else {
      submitResponse = { note: 'no submit URL detected on quiz page' };
    }

    await browser.close();

    // Return 200 and details
    return res.status(200).json({
      status: 'ok',
      extracted: {
        title: pageResult.title,
        submitUrl,
        extractedJson,
        extractedAnswer,
      },
      submitResponse
    });

  } catch (err) {
    console.error('error processing request', err);
    return res.status(500).json({ error: 'server error', message: err.message });
  }
});

// start
app.listen(PORT, () => {
  console.log(`Quiz-solver webhook listening on port ${PORT}`);
});
