// SPDX-License-Identifier: MPL-2.0
"use strict";

const { BlockList, isIP } = require("node:net");

// Do not disclose local, special-use or documentation addresses to an
// external lookup service. Use numeric subnet checks, not IPv6 text prefixes.
const specialV4 = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) specialV4.addSubnet(prefix, bits);
const unicastV6 = new BlockList();
unicastV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
for (const [prefix, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
]) specialV6.addSubnet(prefix, bits, "ipv6");

function publicIp(value) {
  if (typeof value !== "string" || value.includes("%")) return null;
  // Node's dual-stack listener reports IPv4 peers in this dotted form.
  const ip = value.replace(/^::ffff:(?=\d+\.)/i, "");
  const family = isIP(ip);
  if (family === 4) return specialV4.check(ip) ? null : ip;
  if (family !== 6 || !unicastV6.check(ip, "ipv6") || specialV6.check(ip, "ipv6")) return null;
  return ip;
}

module.exports = { publicIp };
