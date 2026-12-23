const KEYWORDS = new Set([
  "import", "export", "from", "const", "let", "var", "function", "async", "await",
  "return", "if", "else", "for", "while", "switch", "case", "break", "continue",
  "try", "catch", "finally", "throw", "new", "class", "extends", "true", "false",
  "null", "undefined", "typeof", "default", "of", "in", "def", "pass", "None", "True", "False",
]);

const TOKEN_RE = /(\/\/.*$|#.*$|'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|`(?:\\.|[^`])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;

export function appendHighlightedLine(target, lineText, filePath = "") {
  const text = String(lineText ?? "");
  const isMd = /\.md$/i.test(filePath);
  if (isMd) {
    if (/^#{1,6}\s/.test(text)) {
      const sp = document.createElement("span");
      sp.className = "tok-kw";
      sp.textContent = text;
      target.append(sp);
      return;
    }
    target.append(document.createTextNode ? document.createTextNode(text) : text);
    return;
  }
  const trimmed = text.trimStart();
  if (trimmed.startsWith("//") || (trimmed.startsWith("#") && !/\.css$/i.test(filePath))) {
    const sp = document.createElement("span");
    sp.className = "tok-com";
    sp.textContent = text;
    target.append(sp);
    return;
  }
  let lastIdx = 0;
  TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      const raw = text.slice(lastIdx, match.index);
      target.append(document.createTextNode ? document.createTextNode(raw) : raw);
    }
    const tok = match[0];
    let cls = "";
    if (tok.startsWith("//") || (tok.startsWith("#") && !/\.css$/i.test(filePath))) cls = "tok-com";
    else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith("`")) cls = "tok-str";
    else if (/^\d/.test(tok)) cls = "tok-num";
    else if (KEYWORDS.has(tok)) cls = "tok-kw";
    if (cls) {
      const sp = document.createElement("span");
      sp.className = cls;
      sp.textContent = tok;
      target.append(sp);
    } else {
      target.append(document.createTextNode ? document.createTextNode(tok) : tok);
    }
    lastIdx = match.index + tok.length;
  }
  if (lastIdx < text.length) {
    const tail = text.slice(lastIdx);
    target.append(document.createTextNode ? document.createTextNode(tail) : tail);
  }
}
