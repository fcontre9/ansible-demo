# Template escaping rules for Ansible/Jinja2

## Rule

Every `{{ }}` interpolation in a Jinja2 template must be evaluated against
its *consumption context* and escaped accordingly:

1. **Should this be escaped?** — Yes, whenever the substituted value can
   contain characters that are special in the target format (quotes,
   backslashes, newlines, control characters, `%`, `&`, `<`, `>`, etc.).
2. **How do I escape it?** — Use the correct filter for the target format.
   If no good answer exists or the answer is nontrivial, report back before
   implementing.

## Contexts in this repo

### systemd EnvironmentFile (`.env`, `/etc/keycloak.env`)

**Files:** `roles/node_express_app/templates/app.env.j2`,
`roles/keycloak/templates/keycloak.env.j2`

systemd `EnvironmentFile` parsing (see `systemd.exec(5)`):
- Values may be unquoted, single-quoted, or double-quoted.
- In unquoted values, `"`, `` ` ``, `$`, and `\` must be backslash-escaped.
- Newlines are not allowed (values are single-line).
- If we write `KEY={{ value }}` without quoting, the raw value is inserted
  verbatim — a password containing `$` or `` ` `` would break parsing or be
  misinterpreted by the shell-like evaluator.

**Fix:** Add a `systemd_env_escape` Jinja2 filter (Python, in a
`filter_plugins/` module) that backslash-escapes `"` `` ` `` `$` `\`, and
always quote the value in the template:

```jinja2
KC_DB_PASSWORD="{{ keycloak_db_password | systemd_env_escape }}"
```

The filter does not add surrounding quotes — the template caller must.

### systemd unit files (`ExecStart`, `Description`, `User`, `Group`, `After`, ...)

**Files:** `roles/node_express_app/templates/node-express.service.j2`,
`roles/keycloak/templates/keycloak.service.j2`

systemd unit escaping (see `systemd.exec(5)`, "Command Lines"):
- `%` must be doubled (`%%`) because `%` is a specifier.
- `\` must be `\\`.
- `"` must be `\"`.
- Control characters (< 0x20 or 0x7F) must be `\xHH`.
- Arguments must be individually quoted and separated by spaces; the whole
  value is prefixed with `:`.

**Fix:** Add a `systemd_exec_escape` Jinja2 filter that takes a list of
strings and returns `: "arg1" "arg2" ...`:

```jinja2
ExecStart={{ [node_bin, app_root ~ "/server.js"] | systemd_exec_escape }}
```

For simple scalar values like `User={{ app_user }}`, apply
`systemd_env_escape` and quote:

```jinja2
User="{{ app_user | systemd_env_escape }}"
```

### JSON (realm import)

**File:** `roles/keycloak/templates/realm.json.j2`

JSON string escaping: `"`, `\`, and control characters must be escaped.

**Fix:** Use Jinja2's built-in `tojson` filter, which produces a valid
JSON string literal including surrounding quotes:

```jinja2
"realm": {{ keycloak_realm | tojson }}
"sslRequired": {{ keycloak_ssl_required | tojson }}
```

Note: `tojson` includes quotes, so it replaces `"{{ x }}"` with
`{{ x | tojson }}`.

### YAML service configs (Prometheus, Loki, Alertmanager)

**Files:** `roles/prometheus/templates/prometheus.yml.j2` (and the other
observability roles' `*.yml.j2`)

YAML scalars change meaning with `:`, `#`, leading `*`/`&`/`!`, quotes,
newlines, and bare words like `yes`/`no`/`on`. A JSON string literal is a valid
YAML double-quoted scalar, and a JSON array/object is valid YAML flow syntax.

**Fix:** Emit every interpolated scalar, list, or mapping with `to_json`
(includes the quotes, like `tojson` above):

```jinja2
scrape_interval: {{ prometheus_scrape_interval | to_json }}
  - targets: {{ [prometheus_web_listen_address] | to_json }}
  - {{ scrape_config | to_json }}
```

Prometheus alert rules use Go-template `{{ $labels.x }}` annotations, which
collide with Jinja, so they ship as a static file
(`roles/prometheus/files/alert_rules.yml`, `copy` not `template`).

### MySQL option file (`zz-ansible.cnf`)

**File:** `roles/mysql/templates/zz-ansible.cnf.j2`

MySQL option file format (see
https://dev.mysql.com/doc/refman/8.0/en/option-files.html):
- Within `[section]` groups, `KEY = value`.
- Values containing `#`, `;`, `"`, `'`, or whitespace should be quoted
  (a `#` comment can start in the middle of an unquoted line).
- Inside double-quoted values: `\"` escapes a double quote, `\\` escapes a
  backslash, `\n`, `\r`, `\t`, `\b`, `\s` are recognized escape sequences.
- Leading and trailing spaces are stripped from values.

**Fix:** Use the `mysql_option_escape` filter (in `filter_plugins/mysql.py`).
It returns the value unquoted when it contains no special characters; otherwise
returns a double-quoted, escaped string:

```jinja2
bind-address = {{ mysql_bind_address | mysql_option_escape }}
port = {{ mysql_port | mysql_option_escape }}
```

Do **not** use `systemd_env_escape` for MySQL option files — it does not
escape `#`, `;`, or `'`, all of which are significant in MySQL option syntax.

### On newlines

MySQL option files treat newlines as line separators, so a newline inside a
value would break parsing. However, the values interpolated into
`zz-ansible.cnf.j2` are known-safe (IPv4 addresses, integer ports, boolean
keywords like `ON`) and come from role defaults — no user input, no shell
injection vector. Escaping newlines is handled by the filter anyway
(`\n`), but the practical risk is negligible since these values are fixed
in defaults and never come from untrusted input.

## Templates audited

| Template | Context | Escaping needed |
|---|---|---|
| `app.env.j2` | systemd EnvironmentFile | `systemd_env_escape` + quotes |
| `keycloak.env.j2` | systemd EnvironmentFile | `systemd_env_escape` + quotes |
| `node-express.service.j2` | systemd unit | `systemd_env_escape` for scalars, `systemd_exec_escape` for `ExecStart` list |
| `keycloak.service.j2` | systemd unit | `systemd_env_escape` for scalars, `systemd_exec_escape` for `ExecStart` list |
| `realm.json.j2` | JSON | `tojson` |
| `zz-ansible.cnf.j2` | MySQL option file | `mysql_option_escape` |
| `prometheus.yml.j2` | YAML | `to_json` |
| `prometheus.env.j2` | systemd EnvironmentFile | `systemd_env_escape` + quotes (keys asserted as env names) |
| `prometheus.service.j2` | systemd unit | `systemd_env_escape` for scalars, `systemd_exec_escape` for `ExecStart` list |
| `loki.yml.j2` | YAML | `to_json` (ports via `int`) |
| `loki.env.j2` | systemd EnvironmentFile | `systemd_env_escape` + quotes (keys asserted as env names) |
| `loki.service.j2` | systemd unit | `systemd_env_escape` for scalars, `systemd_exec_escape` for `ExecStart` list |
| `alertmanager.yml.j2` | YAML | `to_json` (SMTP password kept out of it: separate file via `copy` `content`) |
| `alertmanager.env.j2` | systemd EnvironmentFile | `systemd_env_escape` + quotes (keys asserted as env names) |
| `alertmanager.service.j2` | systemd unit | `systemd_env_escape` for scalars, `systemd_exec_escape` for `ExecStart` list |

## Implementation plan

1. Create `filter_plugins/systemd.py` with `systemd_env_escape` and
   `systemd_exec_escape` filters.
2. Create `filter_plugins/mysql.py` with `mysql_option_escape` filter.
3. Register the filter plugin directory in `ansible.cfg` (`filter_plugins = filter_plugins`).
4. Update each template to apply the correct filter and quoting.
5. Verify with `ansible-playbook --syntax-check` and a full inttest run.