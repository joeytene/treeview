// Vercel serverless entry point.
//
// Vercel invokes the default export of files under api/ as a request handler.
// An Express app *is* a (req, res) function, so exporting it directly is all
// that's required — no adapter needed. server.js only calls app.listen() when
// it is the main module, so importing it here binds no port.
module.exports = require("../server.js");
