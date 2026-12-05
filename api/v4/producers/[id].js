// GET /api/v4/producers/{id}  — thin shim (added t257, v2.6.0)
//
// Vercel maps the dynamic segment to this file and passes {id} in req.query.
// The real handler (list + detail branching) lives in ../producers.js and is
// shared verbatim so the two URLs can never drift apart.
module.exports = require("../producers.js");
