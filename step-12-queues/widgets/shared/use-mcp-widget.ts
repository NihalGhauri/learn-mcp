import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useDocumentTheme, useHostStyleVariables } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

export type ToolResultPayload = Parameters<NonNullable<App["ontoolresult"]>>[0];

export interface SafeAreaInsets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export interface WidgetState {
	app: App | null;
	isConnected: boolean;
	error: Error | null;
	hostContext: McpUiHostContext | null;
	toolInput: Record<string, unknown> | null;
	toolResult: ToolResultPayload | null;
	safeAreaInsets: SafeAreaInsets;
	isCancelled: boolean;
}

const DEFAULT_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Shared hook for Stockroom React widgets built strictly on standard
 * `@modelcontextprotocol/ext-apps` APIs (no client-specific extensions).
 */
export function useMcpWidget(widgetName: string, version = "0.1.0"): WidgetState {
	const [hostContext, setHostContext] = useState<McpUiHostContext | null>(null);
	const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
	const [toolResult, setToolResult] = useState<ToolResultPayload | null>(null);
	const [isCancelled, setIsCancelled] = useState(false);

	const { app, isConnected, error } = useApp({
		appInfo: { name: widgetName, version },
		capabilities: {},
		autoResize: true,
		onAppCreated: (appInstance) => {
			// Register every handler before the hook calls appInstance.connect().
			appInstance.ontoolinput = (params) => {
				setIsCancelled(false);
				setToolInput((params.arguments as Record<string, unknown> | undefined) ?? null);
			};
			appInstance.ontoolresult = (result) => {
				setIsCancelled(false);
				setToolResult(result);
			};
			appInstance.ontoolcancelled = () => {
				setIsCancelled(true);
			};
			appInstance.onhostcontextchanged = (ctx) => {
				setHostContext((prev) => ({ ...(prev ?? {}), ...ctx }));
			};
		},
	});

	// Apply host style variables and theme using the official ext-apps React hooks.
	useHostStyleVariables(app, app?.getHostContext());
	const theme = useDocumentTheme();

	useEffect(() => {
		document.documentElement.classList.toggle("dark", theme === "dark");
	}, [theme]);

	useEffect(() => {
		if (!isConnected || !app) {
			return;
		}
		const initial = app.getHostContext();
		if (initial) {
			setHostContext(initial);
		}
	}, [app, isConnected]);

	return {
		app,
		isConnected,
		error,
		hostContext,
		toolInput,
		toolResult,
		safeAreaInsets: hostContext?.safeAreaInsets ?? DEFAULT_INSETS,
		isCancelled,
	};
}
