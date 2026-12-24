const path = require('path');
const fs = require('fs');
const handleRequest = require('../server');

// Explicit reference so Vercel File Tracing (@vercel/nft) always bundles seed historical draws
const SEED_PATH = path.join(__dirname, '..', 'data', 'xsmb_draws.json');
if (fs.existsSync(SEED_PATH)) {
  // Bundled seed verified
}

module.exports = async function vercelHandler(req, res) {
  return handleRequest(req, res);
};
