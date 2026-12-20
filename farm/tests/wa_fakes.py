"""Test doubles for the WhatsApp concierge suites.

FakeTransport implements the same Transport contract as BridgeTransport
(test_whatsapp_transport.py runs the shared contract suite against both, so
the fake can't drift from the real one — that's what keeps the Option B
cutover honest). StubHorizon is a tiny in-process HTTP server standing in
for the Node API.
"""

import json
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

from farm.whatsapp.transport import Inbound, TransportError


class QuietHTTPServer(HTTPServer):
    """HTTPServer without the reverse-DNS lookup in server_bind (socket.getfqdn
    can stall for ~30s on macOS)."""

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name = "localhost"
        self.server_port = self.socket.getsockname()[1]


class FakeTransport:
    def __init__(self):
        self.messages: list[Inbound] = []
        self.sent: list[tuple[str, str]] = []
        self.fail_send = False
        self._next = 0

    def seed(self, text, *, sender="15550001111@s.whatsapp.net", chat="15550001111@s.whatsapp.net",
             msg_id=None, ts="2026-07-20 10:00:00"):
        self._next += 1
        msg = Inbound(
            msg_id=msg_id or f"MSG-{self._next}",
            chat_jid=chat,
            sender_jid=sender,
            text=text,
            ts=ts,
            cursor=self._next,
        )
        self.messages.append(msg)
        return msg

    def fetch_new(self, cursor):
        return [m for m in self.messages if m.cursor > cursor]

    def latest_cursor(self):
        return max((m.cursor for m in self.messages), default=0)

    def send(self, chat_jid, text):
        if self.fail_send:
            raise TransportError("fake send failure")
        self.sent.append((chat_jid, text))


class StubHorizon:
    """Records every request; canned responses per route pattern.

    items: the /api/items snapshot item list.
    feedback_rerun: whether POST feedback answers {"rerun": true}.
    known_ids: item ids that exist (others 404).
    create_item_result: None -> auto-assign "HZ-<n>" and 200; or a fixed
      (status, body) tuple; or a callable(payload) -> (status, body), for
      tests that need a specific id, an error, or per-call behavior.
    approve_result: None -> auto (404 for unknown ids, else 200 {"ok": true});
      or a fixed (status, body) tuple; or a callable(item_id, step_index,
      payload) -> (status, body).
    autopilot_off_result: HZ-274's kill switch. None -> 200 naming the
      payload's project; or a fixed (status, body) tuple; or a
      callable(payload) -> (status, body).
    retry_result: HZ-786's retry-via-whatsapp. None -> auto (404 for unknown
      ids, else 200 with a retry move); or a fixed (status, body) tuple.
    note_result: HZ-790's gate note-via-whatsapp. None -> auto (404 for
      unknown ids, else 200 {"ok": true, "queued": true}); or a fixed
      (status, body) tuple, answered after the credential and body checks.
    plans: HZ-992's project-scoped Plan read, {(project_id, item_id): body};
      any other pair answers 404 not_found, as the server does for another
      project's item.
    change_set_result: HZ-992's change-set POST. None -> 201 with a new set
      id and no held piece; or a fixed (status, body) tuple. Both serve the
      farmd /internal/projects/... path and the server's
      /api/farm/projects/... path it forwards to.
    details: HZ-1015's named-item detail read, {(project_id, item_id): body}
      for /internal/projects/<pid>/items/<id> and {(None, item_id): body} for
      the shared session's /internal/unowned-items/<id> (and their server
      twins); any other pair answers 404 not_found, as the server does. An
      int body is answered as that status with an error body.
    snapshot: HZ-1015's full snapshot body (projects and items); None serves
      {"items": items}.
    snapshot_failures: how many snapshot reads answer 500 before the stub
      serves the snapshot again.
    reads: HZ-1063's project agent reads, {(project_id, "HZ-7", "checks"):
      body} for /internal/projects/<pid>/items/<id>/<attempts|checks|events>
      and {(project_id, "812", "log-tail"): body} for .../runs/<id>/log-tail
      (and their server twins); any other read answers 200 {"empty": true},
      as the server answers an empty shape for another project's.

    HZ-1015: GETs route on the URL's path; `requests` records the path and
    `queries` records (path, parsed query) for each GET.

    HZ-790: like the server, /feedback and /priority answer 401
    login_required to a caller with no session (no cookie, no bearer token);
    the WhatsApp credential does not count. The two -via-whatsapp routes
    answer 401 without x-wa-approval-secret (present, never compared) and 400
    on a body key the server's schema would refuse.
    """

    def __init__(
        self,
        items=None,
        feedback_rerun=False,
        create_item_result=None,
        approve_result=None,
        autopilot_off_result=None,
        retry_result=None,
        note_result=None,
        plans=None,
        change_set_result=None,
        details=None,
        snapshot=None,
        snapshot_failures=0,
        reads=None,
    ):
        self.items = items or []
        self.feedback_rerun = feedback_rerun
        self.known_ids = {it["id"] for it in self.items}
        self.requests: list[tuple[str, str, dict]] = []
        # HZ-140: (path, [credential header NAMES present]). Names only —
        # a test double must not record, compare or print a secret's value.
        self.auth_headers: list[tuple[str, list[str]]] = []
        self.created_items: list[dict] = []  # payloads POSTed to /api/items
        # (item_id, step, payload) via approve-via-whatsapp; step is the URL's
        # step key, or an int for the numeric form from before HZ-709.
        self.approvals: list[tuple[str, int | str, dict]] = []
        self.create_item_result = create_item_result
        self.approve_result = approve_result
        self.autopilot_offs: list[dict] = []  # payloads POSTed to the kill switch
        self.autopilot_off_result = autopilot_off_result
        self.retry_result = retry_result
        self.note_result = note_result
        # (item_id, step, payload) via note-via-whatsapp, and (item_id,
        # payload) via priority-via-whatsapp — only calls that passed the
        # credential and body checks.
        self.gate_notes: list[tuple[str, str, dict]] = []
        self.priorities: list[tuple[str, dict]] = []
        self.plans = plans or {}
        self.change_set_result = change_set_result
        self.change_sets: list[tuple[int, dict]] = []  # (project_id, payload)
        self.details = details or {}
        self.snapshot = snapshot
        self.snapshot_failures = snapshot_failures
        self.reads = reads or {}
        self.queries: list[tuple[str, dict[str, list[str]]]] = []
        self._create_seq = 0
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _reply(self, code, payload):
                body = json.dumps(payload).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                url = urlsplit(self.path)
                path = url.path
                stub.requests.append(("GET", path, {}))
                stub.queries.append((path, parse_qs(url.query)))
                stub.auth_headers.append((path, stub._header_names(self.headers)))
                if path == "/api/items":
                    return self._reply(200, {"items": stub.items})
                # HZ-140: the concierge reads its snapshot through farmd's
                # loopback API, holding no credential of its own. This stub
                # plays both farmd and the Node server, so it serves the
                # farmd route the concierge actually calls...
                # ...and the secret-gated server route farmd forwards to.
                if path in ("/internal/snapshot", "/api/farm/snapshot"):
                    if stub.snapshot_failures > 0:
                        stub.snapshot_failures -= 1
                        return self._reply(500, {"error": "boom"})
                    return self._reply(200, stub.snapshot if stub.snapshot is not None else {"items": stub.items})
                parts = path.strip("/").split("/")
                # /internal/projects/<pid>/items/<id> (and its server twin)
                if len(parts) in (5, 6) and parts[-4] == "projects" and parts[-2] == "items":
                    return self._reply(*stub._detail((int(parts[-3]), parts[-1])))
                # /internal/unowned-items/<id> (and its server twin)
                if len(parts) in (3, 4) and parts[-2] == "unowned-items":
                    return self._reply(*stub._detail((None, parts[-1])))
                # HZ-1063: /internal/projects/<pid>/<items|runs>/<id>/<read> (and its server twin)
                if len(parts) in (6, 7) and parts[-5] == "projects" and parts[-1] in ("attempts", "checks", "events", "log-tail"):
                    return self._reply(200, stub.reads.get((int(parts[-4]), parts[-2], parts[-1]), {"empty": True}))
                # /internal/projects/<pid>/items/<id>/plan (and its server twin)
                if len(parts) in (6, 7) and parts[-5] == "projects" and parts[-3] == "items" and parts[-1] == "plan":
                    key = (int(parts[-4]), parts[-2])
                    if key in stub.plans:
                        return self._reply(200, stub.plans[key])
                return self._reply(404, {"error": "not_found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                payload = json.loads(self.rfile.read(length) or b"{}")
                stub.requests.append(("POST", self.path, payload))
                stub.auth_headers.append((self.path, stub._header_names(self.headers)))
                if self.path == "/api/items":
                    status, body = stub._handle_create_item(payload)
                    return self._reply(status, body)
                if self.path == "/api/projects/autopilot-off-via-whatsapp":
                    status, body = stub._handle_autopilot_off(payload)
                    return self._reply(status, body)
                parts = self.path.strip("/").split("/")
                # /internal/projects/<pid>/change-sets (and its server twin)
                if len(parts) in (4, 5) and parts[-3] == "projects" and parts[-1] == "change-sets":
                    status, body = stub._handle_change_set(int(parts[-2]), payload)
                    return self._reply(status, body)
                # /api/items/<id>/priority | /api/items/<id>/feedback
                if len(parts) == 4 and parts[:2] == ["api", "items"]:
                    item_id, action = parts[2], parts[3]
                    if action in ("priority", "feedback") and not stub._has_session(self.headers):
                        return self._reply(401, {"error": "login_required"})
                    if action == "priority-via-whatsapp":
                        status, body = stub._handle_wa_priority(item_id, payload, self.headers)
                        return self._reply(status, body)
                    if item_id not in stub.known_ids:
                        return self._reply(404, {"error": "not_found"})
                    if action == "priority":
                        return self._reply(200, {"ok": True})
                    if action == "feedback":
                        key = "rerun" if stub.feedback_rerun else "queued"
                        return self._reply(200, {"ok": True, key: True})
                    if action == "retry-via-whatsapp":
                        status, body = stub._handle_retry(item_id, payload)
                        return self._reply(status, body)
                # /api/items/<id>/gates/<step>/note-via-whatsapp
                if len(parts) == 6 and parts[:2] == ["api", "items"] and parts[3] == "gates" and parts[5] == "note-via-whatsapp":
                    status, body = stub._handle_gate_note(parts[2], parts[4], payload, self.headers)
                    return self._reply(status, body)
                # /api/items/<id>/gates/<step>/approve-via-whatsapp
                if len(parts) == 6 and parts[:2] == ["api", "items"] and parts[3] == "gates" and parts[5] == "approve-via-whatsapp":
                    item_id, step_index = parts[2], int(parts[4]) if parts[4].isdigit() else parts[4]
                    status, body = stub._handle_approve(item_id, step_index, payload)
                    return self._reply(status, body)
                return self._reply(404, {"error": "not_found"})

        self._server = QuietHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        self.url = f"http://127.0.0.1:{self._server.server_port}"

    CREDENTIAL_HEADERS = ("x-farm-secret", "x-wa-approval-secret", "x-farm-agent-secret", "x-human-key", "authorization")

    @staticmethod
    def _header_names(headers) -> list[str]:
        return sorted(name for name in StubHorizon.CREDENTIAL_HEADERS if headers.get(name) is not None)

    def credential_headers_for(self, suffix: str) -> list[list[str]]:
        """Which credential headers rode along with each request to a path —
        by name, never by value."""
        return [names for (path, names) in self.auth_headers if path.endswith(suffix)]

    def posts(self, suffix=None):
        posts = [(p, body) for (m, p, body) in self.requests if m == "POST"]
        return [x for x in posts if suffix is None or x[0].endswith(suffix)]

    def _detail(self, key):
        body = self.details.get(key)
        if body is None:
            return 404, {"error": "not_found"}
        if isinstance(body, int):
            return body, {"error": "boom"}
        return 200, body

    def _handle_create_item(self, payload):
        self.created_items.append(payload)
        if callable(self.create_item_result):
            return self.create_item_result(payload)
        if self.create_item_result is not None:
            return self.create_item_result
        self._create_seq += 1
        item_id = f"HZ-{100 + self._create_seq}"
        self.known_ids.add(item_id)
        return 200, {"ok": True, "id": item_id}

    def _handle_approve(self, item_id, step_index, payload):
        self.approvals.append((item_id, step_index, payload))
        if callable(self.approve_result):
            return self.approve_result(item_id, step_index, payload)
        if self.approve_result is not None:
            return self.approve_result
        if item_id not in self.known_ids:
            return 404, {"error": "not_found"}
        return 200, {"ok": True}

    def _handle_autopilot_off(self, payload):
        self.autopilot_offs.append(payload)
        if callable(self.autopilot_off_result):
            return self.autopilot_off_result(payload)
        if self.autopilot_off_result is not None:
            return self.autopilot_off_result
        return 200, {"ok": True, "project": payload.get("project"), "old": "on", "new": "off"}

    @staticmethod
    def _has_session(headers) -> bool:
        return headers.get("cookie") is not None or headers.get("authorization") is not None

    @staticmethod
    def _wa_refusal(headers, payload, allowed_keys, required_keys):
        """The server's order: the credential first (presence only), then the
        body schema. None when the call passes both."""
        if headers.get("x-wa-approval-secret") is None:
            return 401, {"error": "bad_approval_secret"}
        if not set(payload) <= allowed_keys or any(not payload.get(k) for k in required_keys):
            return 400, {"error": "bad_request"}
        return None

    def _handle_gate_note(self, item_id, step, payload, headers):
        refusal = self._wa_refusal(headers, payload, {"message", "senderJid", "sender"}, ("message", "senderJid"))
        if refusal:
            return refusal
        self.gate_notes.append((item_id, step, payload))
        if self.note_result is not None:
            return self.note_result
        if item_id not in self.known_ids:
            return 404, {"error": "not_found"}
        return 200, {"ok": True, "queued": True}

    def _handle_wa_priority(self, item_id, payload, headers):
        refusal = self._wa_refusal(headers, payload, {"priority", "senderJid", "sender"}, ("priority", "senderJid"))
        if refusal:
            return refusal
        self.priorities.append((item_id, payload))
        if item_id not in self.known_ids:
            return 404, {"error": "not_found"}
        return 200, {"ok": True}

    def _handle_change_set(self, project_id, payload):
        self.change_sets.append((project_id, payload))
        if self.change_set_result is not None:
            return self.change_set_result
        return 201, {"changeSetId": 40 + len(self.change_sets), "contentHash": "h", "revision": 1, "created": True, "held": []}

    def _handle_retry(self, item_id, payload):
        if self.retry_result is not None:
            return self.retry_result
        step = payload.get("from")
        move = {"itemId": item_id, "fromKey": step, "toKey": step, "action": "retry", "note": payload.get("note")}
        return 200, {"ok": True, "move": move}

    def close(self):
        self._server.shutdown()
        self._server.server_close()
