// Verification of the Cloudflare Access JWT on dashboard routes. Access
// already blocks unauthenticated requests at the edge; checking the token here
// as well means a removed or misconfigured Access policy fails closed.
import { createRemoteJWKSet, jwtVerify } from "jose";

// Keyed by certs URL. The key set is configuration, not request state, and
// jose refreshes it when Access rotates its keys.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export interface AccessEnv {
	ACCESS_TEAM_DOMAIN: string; // https://<team>.cloudflareaccess.com
	ACCESS_AUD: string; // the Access application's audience tag
	DASHBOARD_INSECURE_LOCAL?: string; // "1" only in tests and wrangler dev
}

export async function accessUser(req: Request, env: AccessEnv): Promise<string | null> {
	if (env.DASHBOARD_INSECURE_LOCAL === "1") return "local";
	const team = env.ACCESS_TEAM_DOMAIN?.replace(/\/+$/, "");
	if (!team || !env.ACCESS_AUD) return null;
	const token = req.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return null;
	const url = `${team}/cdn-cgi/access/certs`;
	let jwks = keySets.get(url);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(url));
		keySets.set(url, jwks);
	}
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer: team, audience: env.ACCESS_AUD });
		return typeof payload.email === "string" ? payload.email : (payload.sub ?? "access");
	} catch {
		return null;
	}
}
