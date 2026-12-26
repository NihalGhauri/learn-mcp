declare namespace Cloudflare {
	interface Env {
		BETTER_AUTH_SECRET: string;
		BETTER_AUTH_URL?: string;
		SSO_TRUSTED_IDP_ORIGINS?: string;
		EMBEDDINGS_MODE?: string;
		POLICY_SIMILARITY_THRESHOLD?: string;
		PRODUCT_SIMILARITY_THRESHOLD?: string;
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

declare module "*.md?raw" {
	const content: string;
	export default content;
}

declare module "*.html?raw" {
	const content: string;
	export default content;
}
