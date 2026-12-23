/** Test helper: the slice of the TestChimp authorization server that login, refresh and logout talk to. */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startFakeAuthServer() {
  const state = { refreshes: 0, revoked: [] as string[], registered: 0, rejectRefresh: false, cliClientId: undefined as string | undefined };
  let issued = 0;
  let url = "";
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify(value));
      };
      const form = new URLSearchParams(body);
      if (req.url === "/.well-known/oauth-authorization-server") {
        return send(200, {
          issuer: url,
          authorization_endpoint: `${url}/authorize`,
          token_endpoint: `${url}/token`,
          registration_endpoint: `${url}/register`,
          revocation_endpoint: `${url}/revoke`,
          ...(state.cliClientId ? { testchimp_cli_client_id: state.cliClientId } : {}),
        });
      }
      if (req.url === "/register") {
        state.registered++;
        return send(201, { client_id: "dcr-client" });
      }
      if (req.url === "/revoke") {
        state.revoked.push(form.get("token") ?? "");
        return send(200, {});
      }
      if (req.url === "/token") {
        if (form.get("grant_type") === "refresh_token") {
          if (state.rejectRefresh) return send(400, { error: "invalid_grant" });
          state.refreshes++;
        }
        issued++;
        return send(200, { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 1800 });
      }
      send(404, {});
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Plays the browser: approves and follows the loopback redirect. */
  const approve = async (authorizeUrl: string) => {
    const params = new URL(authorizeUrl).searchParams;
    const redirect = new URL(params.get("redirect_uri")!);
    redirect.search = new URLSearchParams({ code: "the-code", state: params.get("state")!, iss: url }).toString();
    await fetch(redirect);
  };
  return { url, state, approve, close: () => new Promise<void>((done) => server.close(() => done())) };
}
