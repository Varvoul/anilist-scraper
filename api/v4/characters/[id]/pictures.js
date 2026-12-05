// GET /api/v4/characters/{id}/pictures — thin shim (added t257, v2.6.0)
//
// Vercel maps the dynamic segments to this file and passes {id} in req.query.
// The real handler (profile + ?pictures=true branch) lives in ../[id].js and
// is shared verbatim so profile and pictures can never drift apart.
module.exports = require("../[id].js");
