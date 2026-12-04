// Files bundled as text by the "rules" in wrangler.jsonc.
declare module "*.html" {
	const text: string;
	export default text;
}
declare module "*.css" {
	const text: string;
	export default text;
}
declare module "*.ui.js" {
	const text: string;
	export default text;
}
