'use strict';
// The page's HTML, shared by the extension and the browser test server.

const crypto = require('node:crypto');

const makeNonce = () => crypto.randomBytes(18).toString('hex');

// connectSrc is only for the browser test server, whose stand-in for VS Code talks over fetch.
function buildHtml({ cspSource, nonce, cssUri, jsUri, prelude, connectSrc }) {
  const csp = ["default-src 'none'", `style-src ${cspSource}`, `script-src 'nonce-${nonce}'`, 'img-src data:', "base-uri 'none'", "form-action 'none'"]
    .concat(connectSrc ? [`connect-src ${connectSrc}`] : []).join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SQLite database</title>
<link rel="stylesheet" href="${cssUri}">
</head>
<body>
<div id="app"><p class="opening" role="status">Opening the database…</p></div>
${prelude ? `<script nonce="${nonce}">${prelude}</script>\n` : ''}<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>
`;
}

module.exports = { buildHtml, makeNonce };
