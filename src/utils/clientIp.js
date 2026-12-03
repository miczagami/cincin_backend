const config = require("../config");

/**
 * The client's IP address. Behind a proxy every request arrives from the proxy's address, so this
 * reads the client IP header it sets (config.clientIpHeader) when one is configured.
 */
const clientIp = (req) =>
  (config.clientIpHeader && req.get(config.clientIpHeader)?.split(",")[0].trim()) || req.ip;

module.exports = { clientIp };
