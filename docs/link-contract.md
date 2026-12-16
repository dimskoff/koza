# Short link input contract

<!-- Generated from server/contract.json. Run node scripts/generate-link-contract.mjs after edits. -->

Use `POST /api/v1/shorten`. The API validates the same input again before applying instance-specific destination and availability checks.

- Destination: at most 2048 input characters before URL encoding. A plain domain defaults to HTTPS.
- Bare app schemes: `mailto`, `tel`, `sms`, `magnet`, `geo`. Other app schemes need `://`.
- Disallowed schemes: `javascript:`, `vbscript:`, `data:`, `blob:`, `file:`, `filesystem:`, `about:`, `view-source:`, `chrome:`, `edge:`. Embedded credentials are not allowed.
- Optional slug: `^[a-z0-9_-]{3,32}$` after trimming and lowercasing.
- Reserved names: `www`, `api`, `admin`, `app`, `mail`, `blog`, `status`, `docs`, `help`, `health`, `healthz`, `policy`, `login`, `signup`, `dashboard`, `beta`, `about`, `terms`, `privacy`, `abuse`, `report`, `box`, `r`, `room`, `signal`, `stream`, `self-host`, `favicon.ico`, `robots.txt`, `_next`, `static`, `livez`, `readyz`.
- A password needs at least 4 characters. Choose either a link password or password rules.
- Up to 10 rules with up to 5 conditions each. All conditions must match. The first matching rule wins. Use an empty `when` array only for a final catch-all rule.
- Text conditions: up to 300 characters. Messages: up to 500 characters.
- Actions: `redirect`, `password`, `notice`, `block`.

| Field | Operators | Value |
| --- | --- | --- |
| `country` | `is`, `is_not` | codes |
| `vpn` | `is`, `is_not` | none |
| `datacenter` | `is`, `is_not` | none |
| `ip` | `is`, `is_not` | 1–50 IPv4/IPv6 addresses or networks |
| `ip_burst` | `gt` | 0–1000000000, whole numbers |
| `visits` | `gt`, `lt`, `gte` | 0–1000000000, whole numbers |
| `param` | `is`, `is_not`, `contains`, `exists` | Key up to 64 characters. Text, including leading zeroes; no value for `exists`. |
| `device` | `is`, `is_not` | `mobile`, `tablet`, `desktop`, `bot` |
| `os` | `is`, `is_not` | `ios`, `android`, `windows`, `macos`, `linux` |
| `language` | `is`, `is_not` | codes |
| `referrer` | `contains`, `not_contains` | text |
| `date` | `before`, `after` | date |
| `random` | `lt` | 1–99, whole numbers |

## Example

```json
{
  "url": "https://example.com/start",
  "rules": [
    {
      "when": [
        {
          "field": "param",
          "key": "src",
          "op": "is",
          "value": "tg"
        }
      ],
      "then": {
        "action": "redirect",
        "url": "https://example.org/offer"
      }
    }
  ]
}
```
