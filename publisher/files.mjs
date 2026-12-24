import { posix } from 'node:path';
import { Marked } from 'marked';
import { parse, parseFragment, serialize } from 'parse5';
import { parse as parseScript } from 'acorn';

export const MiB = 1024 ** 2;
export const limits = { file: 20 * MiB, work: 50 * MiB, count: 500 };
export const types = {
  html: 'text/html', htm: 'text/html', md: 'text/html', markdown: 'text/html',
  css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  csv: 'text/csv', txt: 'text/plain', woff: 'font/woff', woff2: 'font/woff2',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon'
};
export const ext = name => posix.extname(name).slice(1).toLowerCase();
const image = name => types[ext(name)]?.startsWith('image/');
const markdown = name => ['md', 'markdown'].includes(ext(name));
const document = name => types[ext(name)] === 'text/html';
export const problem = (status, code, message, details) =>
  Object.assign(new Error(message), { status, code, details });
const invalid = (path, reason) => problem(422, 'INVALID_FILE', reason, { path });

export function ignored(name) {
  return name.split('/').some(part => ['.git', 'node_modules', '.ds_store', 'thumbs.db', 'desktop.ini', '__macosx'].includes(part.toLowerCase()));
}

export function validPath(name) {
  return typeof name === 'string' && Buffer.byteLength(name) <= 600 &&
    name.split('/').every(part => part && Buffer.byteLength(part) <= 240 && !part.startsWith('.') &&
      !/[:\\\u0000-\u001f\u007f]/u.test(part));
}

function sensitive(name, bytes) {
  const basename = posix.basename(name).toLowerCase();
  return /^(?:\.env(?:\.|$)|id_(?:rsa|ed25519|ecdsa|dsa)$)|\.(?:pem|key|p12|pfx|miao-key)$/.test(basename) ||
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(bytes.toString('latin1')) ||
    (/\.(?:json|txt|csv|html?|md|markdown|js|mjs)$/i.test(name) && /\bmiao_(?:guest|account|operator)_[a-f0-9]{48,}\b/.test(bytes.toString('utf8')));
}

export function checkFiles(rows, selected) {
  if (!Array.isArray(rows) || !rows.length) throw problem(422, 'INVALID_FILE', '请选择成品文件');
  if (rows.length > limits.count) throw problem(413, 'LIMIT_EXCEEDED', '文件数量超限', { limit: limits.count, actual: rows.length });
  const files = new Map();
  const normalized = new Set();
  let size = 0;
  for (const row of rows) {
    const name = row?.path;
    if (!validPath(name) || ignored(name) || !Object.hasOwn(types, ext(name))) throw invalid(name, '路径或文件类型不受支持');
    if (normalized.has(name.normalize('NFC'))) throw invalid(name, '路径重复');
    if (typeof row.base64 !== 'string' || row.base64.length % 4 || /[^A-Za-z0-9+/=]|=[^=]|={3}/.test(row.base64)) {
      throw invalid(name, '文件编码无效');
    }
    const bytes = Buffer.from(row.base64, 'base64');
    if (bytes.toString('base64') !== row.base64) throw invalid(name, '文件编码无效');
    if (bytes.length > limits.file) throw problem(413, 'LIMIT_EXCEEDED', '单文件大小超限', { path: name, limit: limits.file, actual: bytes.length });
    size += bytes.length;
    if (size > limits.work) throw problem(413, 'LIMIT_EXCEEDED', '作品大小超限', { limit: limits.work, actual: size });
    if (sensitive(name, bytes)) throw invalid(name, '文件包含私钥或管理凭证');
    files.set(name, bytes);
    normalized.add(name.normalize('NFC'));
  }
  for (const name of files.keys()) {
    let parent = posix.dirname(name.normalize('NFC'));
    while (parent !== '.') {
      if (normalized.has(parent)) throw invalid(name, '文件与目录同名');
      parent = posix.dirname(parent);
    }
  }
  const docs = [...files.keys()].filter(document).sort();
  const candidates = [...docs, ...(files.size === 1 ? [...files.keys()].filter(image) : [])];
  const entry = selected ?? ['index.html', 'index.htm', 'index.md', 'README.md'].find(name => files.has(name)) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!entry) throw problem(422, 'ENTRY_REQUIRED', '请选择 HTML、Markdown 入口或单张图片', { candidates });
  if (!candidates.includes(entry) || !files.get(entry)?.length) throw invalid(entry, '入口不存在、为空或类型不受支持');
  for (const [name, value] of files) {
    if (document(name) || ext(name) === 'css') checkReferences(name, value.toString('utf8'), files);
  }
  return { files, entry, bytes: size };
}

const cssPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)'"]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
function cssRefs(value) {
  return Array.from(value.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(cssPattern),
    match => match.slice(1).find(part => part !== undefined));
}

function visit(node, callback) {
  for (const child of node.childNodes ?? []) {
    callback(child);
    visit(child, callback);
  }
}

function checkReferences(name, value, files) {
  const references = [];
  const add = (url, link = false) => { if (url) references.push({ url, link }); };
  if (ext(name) === 'css') cssRefs(value).forEach(url => add(url));
  else {
    const source = markdown(name) ? parseFragment(renderMarkdown(value)) : parse(value);
    visit(source, node => {
      const attrs = Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]));
      for (const tag of ['script', 'img', 'source', 'audio', 'video', 'track', 'input', 'iframe']) {
        if (node.tagName === tag) add(attrs.src);
      }
      if (node.tagName === 'video') add(attrs.poster);
      if (node.tagName === 'link' && /(?:^|\s)(stylesheet|icon|preload|modulepreload|manifest)(?:\s|$)/i.test(attrs.rel ?? '')) add(attrs.href);
      if (node.tagName === 'a') add(attrs.href, true);
      if (attrs.style) cssRefs(attrs.style).forEach(url => add(url));
      if (node.tagName === 'style') cssRefs(node.childNodes.map(child => child.value ?? '').join('')).forEach(url => add(url));
    });
  }
  for (const { url: original, link } of references) {
    const url = original.trim();
    if (!url || /^[#?]/.test(url) || /^(?:data|blob):/i.test(url)) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) {
      if (link) continue;
      throw invalid(name, '请将外部依赖随作品上传：' + url.split(/[?#]/)[0].slice(0, 160));
    }
    let path;
    try { path = decodeURIComponent(url.split(/[?#]/)[0]); }
    catch { throw invalid(name, '引用地址编码无效'); }
    const target = posix.normalize(path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(name), path));
    const directory = target === '.' ? '' : target.replace(/\/$/, '') + '/';
    if (target === '.' || files.has(target) || files.has(directory + 'index.html') || files.has(directory + 'index.htm')) continue;
    throw invalid(name, '未找到本地引用：' + path.slice(0, 200));
  }
}

const mdTags = new Set('p h1 h2 h3 h4 h5 h6 ul ol li pre code blockquote table thead tbody tr th td hr br a img strong em del input'.split(' '));
const mdRenderer = new Marked({
  renderer: { html({ text }) { return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); } }
});
export function renderMarkdown(value, linkTarget, imageTarget) {
  const parsed = parseFragment(mdRenderer.parse(value));
  const anchors = new Set();
  function clean(parent) {
    parent.childNodes = (parent.childNodes ?? []).filter(node => node.nodeName === '#text' || mdTags.has(node.tagName));
    for (const node of parent.childNodes) {
      if (!node.tagName) continue;
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      node.attrs = [];
      const set = (name, value) => { if (value !== undefined) node.attrs.push({ name, value }); };
      if (node.tagName === 'a' || node.tagName === 'img') {
        const name = node.tagName === 'a' ? 'href' : 'src';
        const url = attrs[name]?.trim();
        if (url && !/[\u0000-\u0020\\]/.test(url) && !url.startsWith('//') &&
          (!/^[a-z][a-z0-9+.-]*:/i.test(url) || (name === 'href' && /^(https?:|mailto:)/i.test(url)))) {
          const href = name === 'href' ? linkTarget?.(url) : undefined;
          set(name, href ?? (name === 'src' ? imageTarget?.(url) : undefined) ?? url);
          if (href) set('target', '_top');
        }
        set('title', attrs.title);
        if (name === 'src') set('alt', attrs.alt);
      }
      if (node.tagName === 'ol' && /^\d+$/.test(attrs.start)) set('start', attrs.start);
      if (node.tagName === 'input') {
        set('type', 'checkbox');
        set('disabled', '');
        if (Object.hasOwn(attrs, 'checked')) set('checked', '');
      }
      if (/^h[1-6]$/.test(node.tagName)) {
        const heading = [];
        visit(node, child => { if (child.nodeName === '#text') heading.push(child.value); });
        const base = heading.join('').toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-') || 'section';
        let anchor = base;
        for (let count = 2; anchors.has(anchor); count++) anchor = base + '-' + count;
        anchors.add(anchor);
        set('id', anchor);
      }
      clean(node);
    }
  }
  clean(parsed);
  return serialize(parsed);
}

export const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
export { markdown, image };

export function rootAsset(url, prefix) {
  return /^\/(?![\/\\])/.test(url) ? prefix + url : url;
}

function rewriteCSS(value, prefix) {
  return value.replace(cssPattern, (expression, ...matches) => {
    const url = matches.slice(0, 5).find(part => part !== undefined);
    const mapped = rootAsset(url, prefix);
    const at = expression.indexOf(url);
    return mapped === url ? expression : expression.slice(0, at) + mapped + expression.slice(at + url.length);
  });
}

function rewriteScript(value, prefix, scriptType) {
  if (!value.includes('/')) return value;
  let tree;
  try { tree = parseScript(value, { ecmaVersion: 'latest', sourceType: scriptType, allowHashBang: true }); }
  catch { return value; }
  const replacements = new Map();
  function argument(arg) {
    if (typeof arg?.value === 'string') {
      const mapped = rootAsset(arg.value, prefix);
      if (mapped !== arg.value) replacements.set(arg.start, { start: arg.start, end: arg.end, value: JSON.stringify(mapped).replaceAll('<', '\\u003c') });
    }
  }
  const nodes = [tree];
  while (nodes.length) {
    const node = nodes.pop();
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)) argument(node.source);
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node.callee;
      const name = callee.name ?? (!callee.computed ? callee.property?.name : undefined);
      if (['fetch', 'URL', 'Request', 'importScripts'].includes(name)) argument(node.arguments[0]);
      if (name === 'open') argument(node.arguments[1]);
      if (name === 'setAttribute' && ['src', 'href', 'poster'].includes(node.arguments[0]?.value)) argument(node.arguments[1]);
    }
    if (node.type === 'AssignmentExpression' && ['src', 'href', 'poster'].includes(node.left.property?.name)) argument(node.right);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) nodes.push(...child.filter(item => item && typeof item.type === 'string'));
      else if (child && typeof child.type === 'string') nodes.push(child);
    }
  }
  for (const item of [...replacements.values()].sort((left, right) => right.start - left.start)) {
    value = value.slice(0, item.start) + item.value + value.slice(item.end);
  }
  return value;
}

function rewritePage(value, prefix) {
  const document = parse(value, { sourceCodeLocationInfo: true });
  const patches = [];
  function replace(location, replacement) {
    if (location && value.slice(location.startOffset, location.endOffset) !== replacement) {
      patches.push({ ...location, replacement });
    }
  }
  visit(document, node => {
    const location = node.sourceCodeLocation;
    if (!location) return;
    for (const attr of node.attrs ?? []) {
      let rewritten = attr.value;
      if (['href', 'src', 'poster'].includes(attr.name)) rewritten = rootAsset(attr.value, prefix);
      if (attr.name === 'srcset') rewritten = attr.value.replace(/(^|,\s*)(\/(?!\/)[^\s,]+)/g, (_, separator, url) => separator + rootAsset(url, prefix));
      if (attr.name === 'style') rewritten = rewriteCSS(attr.value, prefix);
      if (attr.name.startsWith('on')) rewritten = rewriteScript(attr.value, prefix, 'script');
      if (rewritten !== attr.value) replace(location.attrs?.[attr.name],
        attr.name + '="' + rewritten.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"');
    }
    if (node.tagName === 'style' || node.tagName === 'script') {
      const type = node.attrs.find(attr => attr.name === 'type')?.value ?? '';
      for (const child of node.childNodes ?? []) {
        if (node.tagName === 'style') replace(child.sourceCodeLocation, rewriteCSS(child.value, prefix));
        else if (!type || /^(?:module|text\/javascript|application\/javascript)$/.test(type)) {
          replace(child.sourceCodeLocation, rewriteScript(child.value, prefix, type === 'module' ? 'module' : 'script'));
        }
      }
    }
  });
  for (const patch of patches.sort((left, right) => right.startOffset - left.startOffset)) {
    value = value.slice(0, patch.startOffset) + patch.replacement + value.slice(patch.endOffset);
  }
  return value;
}

export function routeStatic(name, bytes, prefix) {
  switch (ext(name)) {
    case 'html':
    case 'htm': return rewritePage(bytes.toString('utf8'), prefix);
    case 'css': return rewriteCSS(bytes.toString('utf8'), prefix);
    case 'js':
    case 'mjs': return rewriteScript(bytes.toString('utf8'), prefix, 'module');
    default: return bytes;
  }
}
