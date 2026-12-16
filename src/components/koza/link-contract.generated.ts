// SPDX-License-Identifier: MPL-2.0
// Generated from server/contract.json by scripts/generate-link-contract.mjs. Do not edit.
export type FieldId = "country" | "vpn" | "datacenter" | "ip" | "ip_burst" | "visits" | "param" | "device" | "os" | "language" | "referrer" | "date" | "random";
export type ActionId = "redirect" | "password" | "notice" | "block";
export type OperatorId = "is" | "is_not" | "gt" | "lt" | "gte" | "contains" | "exists" | "not_contains" | "before" | "after";
export type ValueKind = "codes" | "none" | "cidrs" | "int" | "param" | "enum" | "text" | "date" | "percent";
export type EnumValue = "mobile" | "tablet" | "desktop" | "bot" | "ios" | "android" | "windows" | "macos" | "linux";
export type LinkCondition =
  | { field: "country"; op: "is" | "is_not"; value: string }
  | { field: "vpn"; op: "is" | "is_not" }
  | { field: "datacenter"; op: "is" | "is_not" }
  | { field: "ip"; op: "is" | "is_not"; value: string }
  | { field: "ip_burst"; op: "gt"; value: string | number }
  | { field: "visits"; op: "gt" | "lt" | "gte"; value: string | number }
  | { field: "param"; op: "is" | "is_not" | "contains"; key: string; value: string }
  | { field: "param"; op: "exists"; key: string }
  | { field: "device"; op: "is" | "is_not"; value: "mobile" | "tablet" | "desktop" | "bot" }
  | { field: "os"; op: "is" | "is_not"; value: "ios" | "android" | "windows" | "macos" | "linux" }
  | { field: "language"; op: "is" | "is_not"; value: string }
  | { field: "referrer"; op: "contains" | "not_contains"; value: string }
  | { field: "date"; op: "before" | "after"; value: string }
  | { field: "random"; op: "lt"; value: string | number };
