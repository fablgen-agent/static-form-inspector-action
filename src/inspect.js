'use strict';

const fs = require('fs');
const path = require('path');

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'vendor', 'dist', 'coverage']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function lineAt(text, offset) {
  return text.slice(0, Math.max(0, offset)).split('\n').length;
}

function attribute(tag, name) {
  const expression = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = tag.match(expression);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function hasAttribute(tag, name) {
  return new RegExp(`\\b${name}(?:\\s*=|\\s|/?>)`, 'i').test(tag);
}

function finding(file, text, offset, severity, rule, message) {
  return { file, line: lineAt(text, offset), severity, rule, message };
}

function hasVisibleSuccessSignal(source) {
  const successCopy = /(?:thank\s+you|successfully\s+(?:sent|submitted|received)|message\s+(?:sent|received)|(?:form|enquiry|inquiry|request)\s+(?:submitted|received))/i;
  const uiMutation = /(?:textContent|innerText|innerHTML|classList\s*\.|style\s*\.|\.reset\s*\(|setAttribute\s*\()/i;
  return successCopy.test(source) && uiMutation.test(source);
}

function hasDeliveryCall(source) {
  return /(?:\bfetch\s*\(|\baxios\s*\.|\bXMLHttpRequest\b|\.ajax\s*\(|\bsendBeacon\s*\(|\bemailjs\s*\.|\.submit\s*\(|\brequestSubmit\s*\()/i.test(source);
}

function matchingParenthesis(source, opening) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = opening; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '(') depth += 1;
    if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function inspectCancelledSubmitHandlers(file, document) {
  const findings = [];
  const contactFormExists = [...document.matchAll(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi)]
    .some(match => /<textarea\b|<input\b[^>]*\btype\s*=\s*["']?(?:email|tel)["']?/i.test(match[0]));
  if (!contactFormExists) return findings;

  for (const opening of document.matchAll(/<form\b[^>]*>/gi)) {
    const handler = attribute(opening[0], 'onsubmit');
    if (!handler || !/(?:preventDefault\s*\(|return\s+false\b)/i.test(handler)) continue;
    if (hasVisibleSuccessSignal(handler) && !hasDeliveryCall(handler)) {
      findings.push(finding(file, document, opening.index, 'warning', 'cancelled-submit-without-delivery', 'Inline submit handler cancels native submission and displays success without a visible delivery call. Confirm that the enquiry is actually sent.'));
    }
  }

  for (const script of document.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (hasAttribute(script[1], 'src')) continue;
    const source = script[2];
    let cursor = 0;
    while (cursor < source.length) {
      const method = source.indexOf('.addEventListener', cursor);
      if (method === -1) break;
      const opening = source.indexOf('(', method);
      if (opening === -1) break;
      const closing = matchingParenthesis(source, opening);
      if (closing === -1) break;
      const call = source.slice(method, closing + 1);
      if (/^\.addEventListener\s*\(\s*["']submit["']\s*,/i.test(call)
        && /\.preventDefault\s*\(/i.test(call)
        && hasVisibleSuccessSignal(call)
        && !hasDeliveryCall(call)) {
        const offset = script.index + script[0].indexOf(script[2]) + method;
        findings.push(finding(file, document, offset, 'warning', 'cancelled-submit-without-delivery', 'Inline submit listener cancels native submission and displays success without a visible delivery call. Confirm that the enquiry is actually sent.'));
      }
      cursor = closing + 1;
    }
  }
  return findings;
}

function inspectForm(file, document, formHtml, offset, closed) {
  const findings = [];
  const openTag = formHtml.match(/^<form\b[^>]*>/i)?.[0] || '<form>';
  const action = attribute(openTag, 'action');
  const method = (attribute(openTag, 'method') || 'get').toLowerCase();
  const hasContactField = /<(?:textarea)\b|<input\b[^>]*\btype\s*=\s*["']?(?:email|tel)["']?/i.test(formHtml);

  if (!closed) {
    findings.push(finding(file, document, offset, 'error', 'unclosed-form', 'Form has no closing </form> tag.'));
  }

  if (action === null) {
    findings.push(finding(file, document, offset, 'warning', 'missing-action', 'Form has no action. Confirm that JavaScript delivers the submission.'));
  } else if (!action.trim() || /^(?:#|javascript:)/i.test(action.trim())) {
    findings.push(finding(file, document, offset, 'error', 'inert-action', `Form action is not a delivery endpoint: ${action || '(empty)'}.`));
  } else if (/^mailto:/i.test(action.trim())) {
    findings.push(finding(file, document, offset, 'warning', 'mailto-action', 'mailto: form actions depend on a configured mail application and are not reliable in-browser submission.'));
  }

  const placeholder = formHtml.match(/(?:YOUR_[A-Z0-9_]*(?:KEY|TOKEN)|REPLACE[_ -]?ME|["'](?:your|test)[-_ ]?(?:access[-_ ]?)?(?:key|token)["'])/i);
  if (placeholder) {
    findings.push(finding(file, document, offset + placeholder.index, 'error', 'placeholder-credential', 'Form contains a placeholder credential or endpoint token.'));
  }

  if (hasContactField && method === 'get') {
    findings.push(finding(file, document, offset, 'warning', 'contact-form-get', 'Contact-like form defaults to GET; submitted values may appear in URLs and logs.'));
  }

  const controls = formHtml.matchAll(/<(input|select|textarea)\b[^>]*>/gi);
  for (const match of controls) {
    const tag = match[0];
    const tagName = match[1].toLowerCase();
    const type = (attribute(tag, 'type') || 'text').toLowerCase();
    if (tagName === 'input' && ['button', 'submit', 'reset', 'image'].includes(type)) continue;
    if (hasAttribute(tag, 'disabled')) continue;
    if (!attribute(tag, 'name')) {
      findings.push(finding(file, document, offset + match.index, 'warning', 'missing-field-name', `${tagName} control has no name, so native form submission will omit its value.`));
    }
  }

  return findings;
}

function inspectHtml(file, text) {
  const findings = [];
  const openings = [...text.matchAll(/<form\b[^>]*>/gi)];
  for (const opening of openings) {
    const start = opening.index;
    const remainder = text.slice(start);
    const closing = /<\/form\s*>/i.exec(remainder);
    const end = closing ? start + closing.index + closing[0].length : text.length;
    findings.push(...inspectForm(file, text, text.slice(start, end), start, Boolean(closing)));
  }
  findings.push(...inspectCancelledSubmitHandlers(file, text));
  return findings;
}

function walk(target, workspace, files, skipped) {
  const resolved = path.resolve(workspace, target);
  const relative = path.relative(workspace, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Path escapes the workspace: ${target}`);

  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Path does not exist: ${target}`);
    throw error;
  }
  if (stat.isSymbolicLink()) {
    skipped.push({ path: relative || '.', reason: 'symbolic link' });
    return;
  }
  if (stat.isDirectory()) {
    if (SKIPPED_DIRECTORIES.has(path.basename(resolved)) && resolved !== workspace) return;
    for (const entry of fs.readdirSync(resolved).sort()) walk(path.join(relative, entry), workspace, files, skipped);
    return;
  }
  if (!stat.isFile() || !/\.html?$/i.test(resolved)) return;
  if (stat.size > MAX_FILE_BYTES) {
    skipped.push({ path: relative, reason: `larger than ${MAX_FILE_BYTES} bytes` });
    return;
  }
  files.add(relative || path.basename(resolved));
}

function scanPaths(workspace, targets) {
  const root = path.resolve(workspace);
  const files = new Set();
  const skipped = [];
  for (const target of targets) walk(target || '.', root, files, skipped);

  const findings = [];
  for (const file of [...files].sort()) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    findings.push(...inspectHtml(file, text));
  }
  return {
    generated_at: new Date().toISOString(),
    files_scanned: files.size,
    forms_scanned: [...files].reduce((count, file) => count + [...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/<form\b[^>]*>/gi)].length, 0),
    findings,
    skipped,
  };
}

module.exports = { inspectHtml, scanPaths };
