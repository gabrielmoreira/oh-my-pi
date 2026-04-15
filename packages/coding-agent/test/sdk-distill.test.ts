import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { DISTILL_FIELD, DISTILL_ON_ERROR_FIELD } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistantMessage(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

describe("createAgentSession distill integration", () => {
	let tempDir: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-distill-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		fs.writeFileSync(path.join(tempDir, "alpha.txt"), "alpha\n");
		fs.writeFileSync(path.join(tempDir, "data.json"), '{"ok":true}\n');
		fs.writeFileSync(path.join(tempDir, "notes.md"), "# Notes\n");
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await authStorage.close();
		try {
			fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// Windows can keep sqlite handles open briefly after disposal; temp cleanup is best-effort in tests.
		}
	});

	test("writes distilled tool output into session context while preserving raw output on the event stream", async () => {
		const seenContexts: Context[] = [];
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelsPath = path.join(tempDir, "models.json");
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic model");

		const streamSimpleSpy = vi.spyOn(ai, "streamSimple").mockImplementation((_model, context) => {
			seenContexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				if (seenContexts.length === 1) {
					stream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							model,
							[
								{
									type: "toolCall",
									id: "tool-1",
									name: "find",
									arguments: {
										pattern: "*",
										[DISTILL_FIELD]: "Return only the JSON file path",
										[DISTILL_ON_ERROR_FIELD]: false,
									},
								},
							],
							"toolUse",
						),
					});
				} else {
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage(model, [{ type: "text", text: "done" }]),
					});
				}
			});
			return stream;
		});

		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(createAssistantMessage(model, [{ type: "text", text: "data.json" }]));

		const settings = Settings.isolated({
			"distill.enabled": true,
			"distill.minLength": 0,
			"distill.display": "distilled",
			"tools.intentTracing": false,
		});
		settings.setModelRole("distill", `${model.provider}/${model.id}`);

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: registry,
			model,
			settings,
			sessionManager: SessionManager.inMemory(tempDir),
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});

		const events: AgentEvent[] = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_end") events.push(event);
		});

		try {
			await session.prompt("List local files and use distill to analyze the file types.");
			await session.agent.waitForIdle();

			expect(session.systemPrompt).toContain(DISTILL_FIELD);
			expect(session.systemPrompt).toContain(DISTILL_ON_ERROR_FIELD);
			expect(streamSimpleSpy).toHaveBeenCalledTimes(2);
			expect(completeSimpleSpy).toHaveBeenCalledTimes(1);
			expect(typeof completeSimpleSpy.mock.calls[0]?.[1]?.messages[0]?.content).toBe("string");
			expect(String(completeSimpleSpy.mock.calls[0]?.[1]?.messages[0]?.content ?? "")).toContain(
				"Return only the JSON file path",
			);

			const secondContext = seenContexts[1];
			const lastToolResult = secondContext?.messages.findLast(
				(message): message is ToolResultMessage => message.role === "toolResult",
			);
			expect(lastToolResult?.content).toEqual([{ type: "text", text: "data.json" }]);

			const storedToolResult = session.messages.find(
				(message): message is ToolResultMessage => message.role === "toolResult",
			);
			expect(storedToolResult?.content).toEqual([{ type: "text", text: "data.json" }]);

			const toolEnd = events.find(
				(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
					event.type === "tool_execution_end",
			);
			expect(toolEnd?.rawContent).toBeDefined();
			expect(JSON.stringify(toolEnd?.rawContent)).toContain("alpha.txt");
			expect(JSON.stringify(toolEnd?.rawContent)).toContain("data.json");
		} finally {
			await session.dispose();
		}
	});
});
