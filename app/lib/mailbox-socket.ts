// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/** Reconnect delay: 1s, 2s, 4s ... capped at 5 minutes so a blocked socket stays cheap. */
export function reconnectDelay(attempt: number): number {
	return Math.min(300_000, 1000 * 2 ** attempt);
}

export interface MailboxSocketOptions {
	url: string;
	/** The server said new mail arrived. */
	onMail: () => void;
	/** We were disconnected and are back (or the tab was hidden for a long time): refetch once. */
	onCatchUp: () => void;
	pingMs?: number;
	/** Refresh after the tab was hidden at least this long (the socket may have been frozen). */
	staleAfterHiddenMs?: number;
	backoff?: (attempt: number) => number;
}

/**
 * A WebSocket that tells us when mail arrives, with keep-alive pings and
 * reconnect-with-backoff. Contains no React so it can be tested on its own.
 * Returns a function that closes it for good.
 */
export function connectMailboxEvents(options: MailboxSocketOptions): () => void {
	const {
		url,
		onMail,
		onCatchUp,
		pingMs = 30_000,
		staleAfterHiddenMs = 60_000,
		backoff = reconnectDelay,
	} = options;

	let socket: WebSocket | null = null;
	let stopped = false;
	let attempt = 0;
	let pingTimer: ReturnType<typeof setInterval> | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let hiddenAt: number | null = null;

	const connect = () => {
		if (stopped) return;
		const ws = new WebSocket(url);
		socket = ws;

		ws.onopen = () => {
			const reconnected = attempt > 0;
			attempt = 0;
			// Mail may have arrived while we were disconnected.
			if (reconnected) onCatchUp();
			clearInterval(pingTimer);
			// The Durable Object answers pings without waking up, so this is free.
			pingTimer = setInterval(() => {
				if (ws.readyState === WebSocket.OPEN) ws.send("ping");
			}, pingMs);
		};

		ws.onmessage = (event) => {
			if (event.data === "pong") return;
			try {
				const message = JSON.parse(String(event.data)) as { type?: string };
				if (message.type === "mail") onMail();
			} catch {
				// Not one of our messages.
			}
		};

		ws.onerror = () => ws.close();

		ws.onclose = () => {
			clearInterval(pingTimer);
			if (stopped || socket !== ws) return;
			reconnectTimer = setTimeout(connect, backoff(attempt++));
		};
	};

	const onVisibility = () => {
		if (document.visibilityState === "hidden") {
			hiddenAt = Date.now();
			return;
		}
		if (hiddenAt !== null && Date.now() - hiddenAt > staleAfterHiddenMs) onCatchUp();
		hiddenAt = null;
		// Back on a dead socket: reconnect now instead of waiting out the backoff.
		if (socket && socket.readyState === WebSocket.CLOSED && !stopped) {
			clearTimeout(reconnectTimer);
			attempt = 0;
			connect();
		}
	};

	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", onVisibility);
	}
	connect();

	return () => {
		stopped = true;
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", onVisibility);
		}
		clearInterval(pingTimer);
		clearTimeout(reconnectTimer);
		socket?.close();
	};
}
