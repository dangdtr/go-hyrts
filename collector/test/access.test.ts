import { describe, expect, it } from "vitest";
import { accessUser } from "../src/access";

const env = { ACCESS_TEAM_DOMAIN: "https://dangdt.cloudflareaccess.com", ACCESS_AUD: "aud" };
const req = (jwt?: string) => new Request("https://hyrts.example/", { headers: jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {} });

describe("accessUser", () => {
	it("fails closed", async () => {
		expect(await accessUser(req(), env)).toBeNull();
		expect(await accessUser(req("not.a.jwt"), env)).toBeNull();
		// alg "none" must never be accepted.
		const none = `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ email: "x@y", aud: "aud" }))}.`;
		expect(await accessUser(req(none), env)).toBeNull();
		// Without configuration nothing passes, even with a header.
		expect(await accessUser(req("a.b.c"), { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" })).toBeNull();
	});
	it("allows the local bypass only when set", async () => {
		expect(await accessUser(req(), { ...env, DASHBOARD_INSECURE_LOCAL: "1" })).toBe("local");
		expect(await accessUser(req(), { ...env, DASHBOARD_INSECURE_LOCAL: "0" })).toBeNull();
	});
});
