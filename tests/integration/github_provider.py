"""A loopback GitHub OAuth fixture with one-use codes, PKCE and public identity."""
import base64
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import secrets
from threading import Thread
from urllib.parse import parse_qs, urlencode, urlsplit


def challenge(verifier):
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode().rstrip("=")


@contextmanager
def github_provider(redirect):
    codes = {}
    tokens = {}

    def issue(subject, handle, proof):
        code = secrets.token_urlsafe(24)
        codes[code] = (subject, handle, proof)
        return code

    class Github(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, document):
            data = json.dumps(document).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            values = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
            get = lambda key: values.get(key, [""])[0]
            proof = codes.pop(get("code"), None)
            if (self.path != "/login/oauth/access_token" or not proof or get("client_id") != "lim-test"
                    or get("client_secret") != "fixture-secret" or get("redirect_uri") != redirect
                    or challenge(get("code_verifier")) != proof[2]):
                self.reply(400, {"error": "bad_verification_code"})
                return
            token = secrets.token_urlsafe(24)
            tokens[token] = {"id": proof[0], "login": proof[1]}
            self.reply(200, {"access_token": token})

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/login/oauth/authorize":
                values = parse_qs(url.query)
                if (values.get("client_id") != ["lim-test"] or values.get("redirect_uri") != [redirect]
                        or values.get("code_challenge_method") != ["S256"] or "scope" in values):
                    self.reply(400, {"error": "invalid_request"})
                    return
                code = issue(7001, "tide-user", values["code_challenge"][0])
                self.send_response(302)
                self.send_header("Location", redirect + "?" + urlencode({"code": code, "state": values["state"][0]}))
                self.end_headers()
                return
            profile = tokens.get(self.headers.get("Authorization", "").removeprefix("Bearer "))
            self.reply(200 if url.path == "/api/v3/user" and profile else 401, profile or {})

    with HTTPServer(("127.0.0.1", 0), Github) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", issue
        finally:
            server.shutdown()
            thread.join()
