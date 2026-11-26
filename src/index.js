import { DurableObject } from "cloudflare:workers";

const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "Mcp-Session-Id"
};

const SESSION_LIFETIME = 24 * 60 * 60 * 1000;
const PAIRING_LIFETIME = 5 * 60 * 1000;
const COMMAND_TIMEOUT = 25000;

function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...CORS, "Content-Type": "application/json" }
    });
}

function randomToken(length = 32) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function randomPairingCode() {
    const bytes = crypto.getRandomValues(new Uint32Array(1));
    return String(100000 + (bytes[0] % 900000));
}

function rpcError(id, code, message) {
    return json({
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code, message }
    });
}

export default {
    async fetch(request, env) {
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS });
        }

        if (!env.STUDIOLINK_DO) {
            return json({
                error: "Missing Durable Object binding STUDIOLINK_DO. Check wrangler.jsonc."
            }, 500);
        }

        try {
            const id = env.STUDIOLINK_DO.idFromName("global");
            const stub = env.STUDIOLINK_DO.get(id);
            return await stub.fetch(request);
        } catch (error) {
            return json({
                error: "StudioLink server error",
                details: String(error)
            }, 500);
        }
    }
};

export class StudioLinkCoordinator extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.ctx = ctx;
        this.env = env;
    }

    async fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname;

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS });
        }

        if (path === "/" && request.method === "GET") {
            return json({
                name: "StudioLink",
                status: "online",
                version: "1.1.0",
                mcp: "/mcp",
                pairing: "/mcp/pair"
            });
        }

        if (path === "/studio/create" && request.method === "POST") {
            return this.createStudio(request);
        }

        if (path === "/mcp/pair" && request.method === "POST") {
            return this.pairAI(request);
        }

        if (path.startsWith("/studio/")) {
            return this.studioRequest(request, path);
        }

        if (path === "/mcp" && request.method === "POST") {
            return this.mcpRequest(request, url);
        }

        return json({ error: "Endpoint not found" }, 404);
    }

    async createStudio(request) {
        const input = await request.json().catch(() => ({}));
        const sessionId = randomToken(16);
        const token = randomToken(32);
        let code;

        do {
            code = randomPairingCode();
        } while (await this.ctx.storage.get("code:" + code));

        const now = Date.now();

        const session = {
            sessionId,
            token,
            code,
            paired: false,
            aiToken: null,
            permissions: {
                Read: true,
                Edit: false,
                Create: false,
                Delete: false
            },
            placeId: Number(input.placeId) || 0,
            gameId: Number(input.gameId) || 0,
            created: now,
            lastSeen: now,
            codeExpires: now + PAIRING_LIFETIME
        };

        await this.ctx.storage.put("session:" + sessionId, session);
        await this.ctx.storage.put("studioToken:" + token, sessionId);
        await this.ctx.storage.put("code:" + code, sessionId);

        return json({
            success: true,
            code,
            token,
            sessionId,
            expiresIn: PAIRING_LIFETIME / 1000
        });
    }

    async pairAI(request) {
        const input = await request.json().catch(() => ({}));
        const code = String(input.code || "").trim();

        if (!/^\d{6}$/.test(code)) {
            return json({ error: "Invalid pairing code" }, 400);
        }

        const sessionId = await this.ctx.storage.get("code:" + code);

        if (!sessionId) {
            return json({ error: "Pairing code not found or expired" }, 404);
        }

        const session = await this.ctx.storage.get("session:" + sessionId);

        if (!session || session.paired || Date.now() > session.codeExpires) {
            await this.ctx.storage.delete("code:" + code);
            return json({ error: "Session unavailable or pairing code expired" }, 409);
        }

        const aiToken = randomToken(32);

        session.paired = true;
        session.aiToken = aiToken;
        session.lastSeen = Date.now();

        await this.ctx.storage.put("session:" + sessionId, session);
        await this.ctx.storage.put("aiToken:" + aiToken, sessionId);
        await this.ctx.storage.delete("code:" + code);

        const origin = new URL(request.url).origin;

        return json({
            success: true,
            message: "StudioLink paired successfully",
            sessionId,
            aiToken,
            mcpEndpoint: origin + "/mcp?sessionId=" + encodeURIComponent(sessionId),
            protocolVersion: "2025-03-26"
        });
    }

    async getSession(request, type = "studio", sessionId = null) {
        const auth = request.headers.get("Authorization") || "";
        const token = auth.replace(/^Bearer\s+/i, "").trim();

        if (!token) return null;

        const storedSessionId = await this.ctx.storage.get(
            (type === "studio" ? "studioToken:" : "aiToken:") + token
        );

        if (!storedSessionId) return null;
        if (sessionId && storedSessionId !== sessionId) return null;

        const session = await this.ctx.storage.get("session:" + storedSessionId);

        if (!session) return null;

        if (Date.now() - session.lastSeen > SESSION_LIFETIME) {
            await this.deleteSession(session);
            return null;
        }

        return session;
    }

    async deleteSession(session) {
        await this.ctx.storage.delete("session:" + session.sessionId);
        await this.ctx.storage.delete("studioToken:" + session.token);

        if (session.aiToken) {
            await this.ctx.storage.delete("aiToken:" + session.aiToken);
        }

        if (session.code) {
            await this.ctx.storage.delete("code:" + session.code);
        }

        await this.ctx.storage.delete("queue:" + session.sessionId);

        const prefix = "response:" + session.sessionId + ":";
        const responses = await this.ctx.storage.list({ prefix });

        for (const key of responses.keys()) {
            await this.ctx.storage.delete(key);
        }
    }

    async studioRequest(request, path) {
        const session = await this.getSession(request, "studio");

        if (!session) {
            return json({ error: "Invalid or expired Studio authentication" }, 401);
        }

        session.lastSeen = Date.now();

        if (path === "/studio/permissions" && request.method === "POST") {
            const input = await request.json().catch(() => ({}));

            session.permissions = {
                Read: input.permissions?.Read === true,
                Edit: input.permissions?.Edit === true,
                Create: input.permissions?.Create === true,
                Delete: input.permissions?.Delete === true
            };

            await this.ctx.storage.put("session:" + session.sessionId, session);

            return json({
                success: true,
                permissions: session.permissions
            });
        }

        if (path === "/studio/poll" && request.method === "GET") {
            const queueKey = "queue:" + session.sessionId;

            const command = await this.ctx.storage.transaction(async transaction => {
                const queue = await transaction.get(queueKey) || [];

                if (queue.length === 0) return null;

                const nextCommand = queue.shift();
                await transaction.put(queueKey, queue);

                return nextCommand;
            });

            await this.ctx.storage.put("session:" + session.sessionId, session);

            return json({
                paired: session.paired,
                command
            });
        }

        if (path === "/studio/respond" && request.method === "POST") {
            const input = await request.json().catch(() => ({}));

            if (!input.id) {
                return json({ error: "Missing command ID" }, 400);
            }

            await this.ctx.storage.put(
                "response:" + session.sessionId + ":" + input.id,
                input.result ?? null
            );

            await this.ctx.storage.put("session:" + session.sessionId, session);

            return json({ success: true });
        }

        if (path === "/studio/disconnect" && request.method === "POST") {
            await this.deleteSession(session);
            return json({ success: true });
        }

        await this.ctx.storage.put("session:" + session.sessionId, session);

        return json({ error: "Unknown Studio endpoint" }, 404);
    }

    async mcpRequest(request, url) {
        const sessionId = url.searchParams.get("sessionId");

        if (!sessionId) {
            return json({ error: "Missing sessionId" }, 400);
        }

        const session = await this.getSession(request, "ai", sessionId);

        if (!session || !session.paired) {
            return json({ error: "Unauthorized AI connection" }, 401);
        }

        const input = await request.json().catch(() => null);

        if (!input || input.jsonrpc !== "2.0" || !input.method) {
            return rpcError(input?.id, -32600, "Invalid JSON-RPC request");
        }

        const id = input.id;

        session.lastSeen = Date.now();
        await this.ctx.storage.put("session:" + session.sessionId, session);

        if (input.method === "initialize") {
            return json({
                jsonrpc: "2.0",
                id,
                result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {
                        tools: { listChanged: false }
                    },
                    serverInfo: {
                        name: "StudioLink",
                        version: "1.1.0"
                    }
                }
            });
        }

        if (
            input.method === "notifications/initialized" ||
            input.method === "notifications/cancelled" ||
            input.method === "notifications/progress"
        ) {
            return new Response(null, { status: 202, headers: CORS });
        }

        if (input.method === "ping") {
            return json({
                jsonrpc: "2.0",
                id,
                result: {}
            });
        }

        if (input.method === "tools/list") {
            return json({
                jsonrpc: "2.0",
                id,
                result: {
                    tools: this.getTools(session.permissions)
                }
            });
        }

        if (input.method === "tools/call") {
            return this.callTool(session, input);
        }

        return rpcError(id, -32601, "Method not found");
    }

    getTools(permissions) {
        const tools = [
            {
                name: "inspect_explorer",
                description: "Inspect Roblox Studio Explorer and its descendants.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: {
                            type: "string",
                            description: "Instance path. Empty means game."
                        }
                    }
                }
            },
            {
                name: "get_property",
                description: "Read a Roblox Instance property.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        property: { type: "string" }
                    },
                    required: ["path", "property"]
                }
            },
            {
                name: "set_property",
                description: "Change a Roblox Instance property.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        property: { type: "string" },
                        value: {}
                    },
                    required: ["path", "property", "value"]
                }
            },
            {
                name: "create_instance",
                description: "Create an Instance in Roblox Studio.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        className: { type: "string" },
                        name: { type: "string" }
                    },
                    required: ["path", "className"]
                }
            },
            {
                name: "delete_instance",
                description: "Delete an Instance in Roblox Studio.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" }
                    },
                    required: ["path"]
                }
            },
            {
                name: "read_script",
                description: "Read the source of a Roblox script.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" }
                    },
                    required: ["path"]
                }
            },
            {
                name: "write_script",
                description: "Replace the source of a Roblox script.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        source: { type: "string" }
                    },
                    required: ["path", "source"]
                }
            }
        ];

        return tools.filter(tool => {
            if (["inspect_explorer", "get_property", "read_script"].includes(tool.name)) {
                return permissions.Read === true;
            }

            if (["set_property", "write_script"].includes(tool.name)) {
                return permissions.Edit === true;
            }

            if (tool.name === "create_instance") {
                return permissions.Create === true;
            }

            if (tool.name === "delete_instance") {
                return permissions.Delete === true;
            }

            return false;
        });
    }

    async callTool(session, input) {
        const id = input.id;
        const name = input.params?.name;
        const args = input.params?.arguments || {};

        const actionMap = {
            inspect_explorer: "inspect",
            get_property: "get_property",
            set_property: "set_property",
            create_instance: "create_instance",
            delete_instance: "delete_instance",
            read_script: "read_source",
            write_script: "write_source"
        };

        const action = actionMap[name];

        if (!action) {
            return rpcError(id, -32602, "Unknown tool");
        }

        const permissionMap = {
            inspect: "Read",
            get_property: "Read",
            read_source: "Read",
            set_property: "Edit",
            write_source: "Edit",
            create_instance: "Create",
            delete_instance: "Delete"
        };

        const permission = permissionMap[action];
        const currentSession = await this.ctx.storage.get("session:" + session.sessionId);

        if (!currentSession || currentSession.permissions[permission] !== true) {
            return json({
                jsonrpc: "2.0",
                id,
                result: {
                    isError: true,
                    content: [{
                        type: "text",
                        text: "Permission denied: " + permission
                    }]
                }
            });
        }

        const commandId = randomToken(16);

        const command = {
            id: commandId,
            action,
            path: args.path || "",
            property: args.property,
            value: args.value,
            className: args.className,
            name: args.name,
            source: args.source
        };

        const queueKey = "queue:" + session.sessionId;

        await this.ctx.storage.transaction(async transaction => {
            const queue = await transaction.get(queueKey) || [];
            queue.push(command);
            await transaction.put(queueKey, queue);
        });

        const responseKey = "response:" + session.sessionId + ":" + commandId;
        const started = Date.now();

        while (Date.now() - started < COMMAND_TIMEOUT) {
            const result = await this.ctx.storage.get(responseKey);

            if (result !== undefined) {
                await this.ctx.storage.delete(responseKey);

                return json({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        isError: result?.Success !== true,
                        content: [{
                            type: "text",
                            text: JSON.stringify(result, null, 2)
                        }]
                    }
                });
            }

            await new Promise(resolve => setTimeout(resolve, 250));
        }

        return json({
            jsonrpc: "2.0",
            id,
            result: {
                isError: true,
                content: [{
                    type: "text",
                    text: "Studio did not respond within 25 seconds. Check that StudioLink is connected and polling."
                }]
            }
        });
    }
}
