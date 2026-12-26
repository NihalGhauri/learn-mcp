declare namespace Cloudflare {
	interface Env {
		BETTER_AUTH_SECRET: string;
		BETTER_AUTH_URL?: string;
		SSO_TRUSTED_IDP_ORIGINS?: string;
	}
}

declare module "*.sql?raw" {
	const content: string;
	export default content;
}

declare module "*.ts?raw" {
	const content: string;
	export default content;
}
