// @name Orb Quest Filler
// @description Completes Discord quests that pay Orbs, accepts them for you, and redeems the reward when it lands.
// @version 1.1.0
// @author froggo
// @permissions network
//
// What it does, in order, for every quest that pays Orbs:
//   1. enrolls you (if it is not accepted yet)
//   2. reports progress until the target is hit
//      - video quests  -> /quests/:id/video-progress
//      - desktop/stream/core activity -> /quests/:id/heartbeat
//   3. redeems the reward once Discord marks it complete
//
// CONFIG is at the top. ORB_ONLY = true keeps it to Orb quests.
//
// Risk, plainly: Discord has been enforcing against quest automation since
// April 2026. This talks to the same endpoints the client uses and it uses
// your account to do it. Being caught means an account action, not a warning.
// Run it on an account you are willing to lose.

(() => {
	"use strict";

	// ============================================================ config

	const CONFIG = {
		OrbOnly: true,          // skip quests that do not pay Orbs
		AutoEnroll: true,       // accept quests for you
		AutoRedeem: true,       // claim the reward when the quest completes
		MaxQuests: 0,           // 0 = no limit
		VideoIntervalMs: 8000,  // how often to report video progress
		HeartbeatMs: 21000,     // how often to report play/stream progress
		VideoStepSeconds: 6,    // seconds of video credited per report
		MaxRetries: 5,          // per quest, per step
		DryRun: false,          // true = say what it would do, call nothing that writes
	};

	const VIDEO_TASKS = new Set(["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE"]);
	const HEARTBEAT_TASKS = new Set(["PLAY_ON_DESKTOP", "STREAM_ON_DESKTOP"]);
	const ACTIVITY_TASKS = new Set(["PLAY_ACTIVITY"]);
	// ACHIEVEMENT_IN_ACTIVITY is deliberately not handled: it needs a forged
	// OAuth grant against the game, and that is the part people actually get
	// banned for. It is reported as "skipped" instead.
	const DESKTOP = new Set(["windows", "linux", "macos"]);

	const state = {
		running: false,
		stopped: false,
		ticking: false,
		channelId: null,
		work: [],
		done: 0,
		failed: 0,
		skipped: 0,
		log: [],
	};

	// ============================================================ helpers

	const pick = (obj, ...keys) => {
		for (const key of keys) {
			const value = obj?.[key];
			if (value !== undefined && value !== null) return value;
		}
		return undefined;
	};

	const say = (level, message) => {
		state.log.push(`[${level}] ${message}`);
		if (state.log.length > 400) state.log.shift();
		try {
			phoenix.log[level]?.(message) ?? phoenix.log.info(message);
		} catch {
			/* logging must never break the run */
		}
	};

	const toast = (message) => {
		try {
			phoenix.ui?.toast?.(message);
		} catch {
			/* same */
		}
	};

	const configOf = (quest) => pick(quest, "config") ?? {};
	const statusOf = (quest) => pick(quest, "user_status", "userStatus") ?? null;

	const tasksOf = (quest) => {
		const config = configOf(quest);
		const taskConfig = pick(config, "task_config_v2", "taskConfigV2") ?? pick(config, "task_config", "taskConfig") ?? {};
		return pick(taskConfig, "tasks") ?? {};
	};

	const taskNameOf = (quest) => {
		const tasks = tasksOf(quest);
		for (const name of [...VIDEO_TASKS, ...HEARTBEAT_TASKS, ...ACTIVITY_TASKS]) {
			if (tasks[name] != null) return name;
		}
		return null;
	};

	const questNameOf = (quest) => {
		const messages = pick(configOf(quest), "messages") ?? {};
		return pick(messages, "quest_name", "questName") ?? `quest ${quest.id}`;
	};

	const expiresOf = (quest) => {
		const raw = pick(configOf(quest), "expires_at", "expiresAt");
		const value = Date.parse(raw ?? "");
		return Number.isFinite(value) ? value : null;
	};

	/**
	 * Orb detection. Discord does not tag rewards with a clean "this is orbs"
	 * field, so this looks for orb-ish keys anywhere in the reward block and
	 * falls back to the reward name. If a quest slips through or gets skipped
	 * wrongly, run with OrbOnly = false and read the log to see what it saw.
	 */
	const orbPayout = (quest) => {
		const config = configOf(quest);
		const rewards = [].concat(pick(config, "rewards") ?? [], pick(config, "reward") ?? []);

		for (const reward of rewards) {
			if (!reward || typeof reward !== "object") continue;

			for (const key of ["orb_quantity", "orbQuantity", "orbs", "orb_amount", "orbAmount"]) {
				const value = Number(reward[key]);
				if (Number.isFinite(value) && value > 0) return value;
			}

			const blob = JSON.stringify(reward).toLowerCase();
			if (blob.includes("orb")) {
				const quantity = Number(pick(reward, "quantity", "amount") ?? 0);
				return Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
			}
		}

		// some quests only say it in the name
		if (/\borbs?\b/i.test(questNameOf(quest))) return 1;
		return 0;
	};

	const isEnrolled = (quest) => Boolean(pick(statusOf(quest) ?? {}, "enrolled_at", "enrolledAt"));
	const isComplete = (quest) => Boolean(pick(statusOf(quest) ?? {}, "completed_at", "completedAt"));
	const isClaimed = (quest) => Boolean(pick(statusOf(quest) ?? {}, "claimed_at", "claimedAt"));

	const progressOf = (quest, taskName) => {
		const progress = pick(statusOf(quest) ?? {}, "progress") ?? {};
		const direct = Number(pick(progress[taskName] ?? {}, "value"));
		if (Number.isFinite(direct)) return direct;

		const fallback = Number(
			pick(statusOf(quest) ?? {}, "stream_progress_seconds", "streamProgressSeconds") ?? 0,
		);
		return Number.isFinite(fallback) ? fallback : 0;
	};

	const targetOf = (quest, taskName) => {
		const data = tasksOf(quest)[taskName] ?? {};
		const target = Number(pick(data, "target") ?? 0);
		return Number.isFinite(target) ? target : 0;
	};

	const isExpired = (quest) => {
		const expires = expiresOf(quest);
		return expires !== null && expires <= Date.now();
	};

	// ============================================================ api

	const api = {
		async get(path) {
			const response = await phoenix.discord.get(path);
			if (!response?.ok) {
				const error = new Error(`GET ${path} -> ${response?.status}`);
				error.status = response?.status;
				throw error;
			}
			try {
				return await response.json();
			} catch {
				return null;
			}
		},
		async post(path, body) {
			const response = await phoenix.discord.post(path, body);
			if (!response?.ok) {
				const error = new Error(`POST ${path} -> ${response?.status}`);
				error.status = response?.status;
				throw error;
			}
			if (response.status === 204) return null;
			try {
				return await response.json();
			} catch {
				return null;
			}
		},
	};

	const retry = async (fn, attempts = 3, delayMs = 1200) => {
		let lastError;
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			try {
				return await fn();
			} catch (error) {
				lastError = error;
				// 401/403 will not fix themselves, and hammering them is worse
				if (error?.status === 401 || error?.status === 403) break;
				if (attempt < attempts) await sleep(delayMs * attempt);
			}
		}
		throw lastError;
	};

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	// ============================================================ channel

	/** A private or voice channel to attribute the activity to. */
	async function findChannelId() {
		if (state.channelId) return state.channelId;

		const dms = await api.get("/users/@me/channels").catch(() => []);
		if (Array.isArray(dms)) {
			const dm = dms.find((channel) => channel?.type === 1 || channel?.type === 3) ?? dms[0];
			if (dm?.id) return (state.channelId = dm.id);
		}

		const guilds = await api.get("/users/@me/guilds").catch(() => []);
		for (const guild of (Array.isArray(guilds) ? guilds : []).slice(0, 3)) {
			const channels = await api.get(`/guilds/${guild.id}/channels`).catch(() => []);
			const voice = (Array.isArray(channels) ? channels : []).find((channel) => channel?.type === 2);
			if (voice?.id) return (state.channelId = voice.id);
		}
		return null;
	}

	// ============================================================ steps

	async function enroll(item) {
		if (isEnrolled(item.quest)) return true;
		if (!CONFIG.AutoEnroll) {
			say("warn", `${item.name}: not accepted, and AutoEnroll is off`);
			return false;
		}
		if (CONFIG.DryRun) {
			say("info", `${item.name}: would accept`);
			return false;
		}

		// the client's accept call has moved around; try the shapes in turn
		for (const path of [`/quests/${item.quest.id}/enroll`, `/quests/${item.quest.id}/enroll-v2`]) {
			try {
				await api.post(path, {});
				say("info", `${item.name}: accepted`);
				return true;
			} catch (error) {
				if (error?.status === 401 || error?.status === 403) return false;
				// 404/400 -> try the next shape
			}
		}
		say("warn", `${item.name}: could not accept automatically — accept it by hand in Discord`);
		return false;
	}

	async function stepVideo(item) {
		if (item.quest && !isComplete(item.quest)) {
			// progress is read live so a completed quest is never over-driven
		}
		if (Date.now() - item.lastPost < CONFIG.VideoIntervalMs) return;

		const enrolledAt = Date.parse(pick(statusOf(item.quest) ?? {}, "enrolled_at", "enrolledAt") ?? "");
		const elapsed = Number.isFinite(enrolledAt) ? Math.floor((Date.now() - enrolledAt) / 1000) : NaN;
		const base = Number.isFinite(elapsed) && elapsed > item.done ? elapsed : item.done;
		const target = Math.min(item.needed, base + CONFIG.VideoStepSeconds);
		if (target <= item.done) return;

		item.lastPost = Date.now();
		if (CONFIG.DryRun) {
			say("info", `${item.name}: would report ${target}/${item.needed}s of video`);
			item.done = target;
			return;
		}

		const timestamp = Math.min(item.needed, target + Math.random() * 0.9);
		const status = await api.post(`/quests/${item.quest.id}/video-progress`, { timestamp });
		item.done = target;
		say("info", `${item.name}: ${Math.floor(item.done)}/${item.needed}`);

		if (!isComplete({ user_status: status }) && item.done >= item.needed) {
			await api.post(`/quests/${item.quest.id}/video-progress`, { timestamp: item.needed });
		}
	}

	async function stepHeartbeat(item, kind) {
		if (!DESKTOP.has(phoenix.platform)) {
			throw Object.assign(new Error("needs the desktop app"), { fatal: true });
		}
		if (Date.now() - item.lastBeat < CONFIG.HeartbeatMs) return;

		const taskData = tasksOf(item.quest)[item.taskName] ?? {};
		const appId = pick(configOf(item.quest).application ?? {}, "id")
			?? pick(taskData.applications?.[0] ?? {}, "id");

		const body = { application_id: appId, terminal: false };
		if (kind === "stream") {
			const channel = await findChannelId();
			if (!channel) throw Object.assign(new Error("no channel to attribute the stream to"), { fatal: true });
			body.stream_key = `call:${channel}:1`;
		}

		item.lastBeat = Date.now();
		if (CONFIG.DryRun) {
			say("info", `${item.name}: would send a ${kind} heartbeat`);
			return;
		}

		const status = await api.post(`/quests/${item.quest.id}/heartbeat`, body);
		const value = Number(pick(status?.progress?.[item.taskName] ?? {}, "value"));
		item.done = Number.isFinite(value) ? value : item.done;
		say("info", `${item.name}: ${Math.floor(item.done)}/${item.needed}`);

		if (item.done >= item.needed) {
			await api.post(`/quests/${item.quest.id}/heartbeat`, { ...body, terminal: true });
		}
	}

	async function stepActivity(item) {
		return stepHeartbeat(item, "activity");
	}

	async function step(item) {
		if (item.done >= item.needed || item.failed) return;
		if (VIDEO_TASKS.has(item.taskName)) return stepVideo(item);
		if (item.taskName === "STREAM_ON_DESKTOP") return stepHeartbeat(item, "stream");
		if (HEARTBEAT_TASKS.has(item.taskName)) return stepHeartbeat(item, "play");
		if (ACTIVITY_TASKS.has(item.taskName)) return stepActivity(item);
	}

	// ============================================================ redeem

	/**
	 * Claiming. The reward normally lands in Gift Inventory on its own, so this
	 * is best effort: the endpoint has changed names more than once, so each
	 * shape is tried and a failure is not fatal — the item is still there.
	 */
	async function redeem(quest) {
		if (!CONFIG.AutoRedeem) return false;
		if (isClaimed(quest)) {
			say("info", `${questNameOf(quest)}: reward already claimed`);
			return true;
		}
		if (CONFIG.DryRun) {
			say("info", `${questNameOf(quest)}: would claim the reward`);
			return false;
		}

		const paths = [
			`/quests/${quest.id}/claim-reward`,
			`/quests/${quest.id}/reward-claim`,
			`/quests/${quest.id}/claim`,
		];

		for (const path of paths) {
			try {
				await api.post(path, {});
				say("info", `${questNameOf(quest)}: reward claimed`);
				toast(`Reward claimed: ${questNameOf(quest)}`);
				return true;
			} catch (error) {
				if (error?.status === 401 || error?.status === 403) return false;
				if (error?.status === 429) {
					await sleep(4000);
					return false;
				}
			}
		}

		// not a failure: the reward is in the Gift Inventory either way
		say("info", `${questNameOf(quest)}: complete, claim it in Gift Inventory`);
		return false;
	}

	// ============================================================ run

	function toItem(quest) {
		const taskName = taskNameOf(quest);
		const status = statusOf(quest) ?? {};
		return {
			quest,
			taskName,
			name: questNameOf(quest),
			orbValue: orbPayout(quest),
			needed: targetOf(quest, taskName),
			done: progressOf(quest, taskName),
			lastPost: 0,
			lastBeat: 0,
			failures: 0,
			failed: false,
			claimed: false,
		};
	}

	function selection(quests) {
		const wanted = [];
		let skippedOrb = 0;
		let skippedUnsupported = 0;
		let skippedExpired = 0;

		for (const quest of quests) {
			if (isExpired(quest)) {
				skippedExpired += 1;
				continue;
			}

			const taskName = taskNameOf(quest);
			if (!taskName) {
				skippedUnsupported += 1;
				continue;
			}

			if (isComplete(quest)) {
				wanted.push({ quest, complete: true });
				continue;
			}

			if (CONFIG.OrbOnly && orbPayout(quest) <= 0) {
				skippedOrb += 1;
				continue;
			}

			wanted.push({ quest, complete: false });
		}

		if (skippedOrb) say("info", `${skippedOrb} quest(s) skipped: no Orb payout`);
		if (skippedUnsupported) say("info", `${skippedUnsupported} quest(s) skipped: task type not handled`);
		if (skippedExpired) say("info", `${skippedExpired} quest(s) skipped: expired`);
		return wanted;
	}

	async function runTick() {
		try {
			for (const item of [...state.work]) {
				if (state.stopped) break;
				if (item.done >= item.needed || item.failed) continue;
				try {
					await step(item);
				} catch (error) {
					const message = String(error?.message ?? error);
					if (error?.fatal) {
						item.failed = true;
						state.failed += 1;
						say("warn", `${item.name} skipped: ${message}`);
					} else {
						item.failures += 1;
						if (item.failures >= CONFIG.MaxRetries) {
							item.failed = true;
							state.failed += 1;
							say("warn", `${item.name} gave up after ${item.failures}: ${message}`);
						} else {
							say("warn", `${item.name} retry ${item.failures}/${CONFIG.MaxRetries}: ${message}`);
						}
					}
				}
			}

			const finished = state.work.filter((item) => item.done >= item.needed && !item.failed);
			for (const item of finished) {
				if (!item.claimed) {
					item.claimed = true;
					state.done += 1;
					say("info", `${item.name}: complete (${item.done}/${item.needed})`);
					await redeem(item.quest).catch(() => {});
				}
			}

			state.work = state.work.filter((item) => item.done < item.needed && !item.failed);

			if (!state.work.length) {
				state.running = false;
				const orbs = finished.reduce((total, item) => total + (item.orbValue || 0), 0);
				const summary = [
					`${state.done} quest(s) finished`,
					state.failed ? `${state.failed} failed` : null,
					state.skipped ? `${state.skipped} skipped` : null,
					orbs ? `~${orbs} orbs` : null,
				].filter(Boolean).join(" · ");
				say("info", summary);
				toast(state.done
					? `Orb Quest Filler: ${summary}`
					: "Orb Quest Filler: nothing to complete");
			}
		} finally {
			state.ticking = false;
		}
	}

	function tick() {
		if (state.ticking || !state.work.length || state.stopped) return;
		state.ticking = true;
		void runTick();
	}

	async function run() {
		if (state.running) {
			tick();
			return state;
		}

		state.running = true;
		state.stopped = false;
		state.done = 0;
		state.failed = 0;
		state.skipped = 0;
		state.work = [];

		try {
			say("info", `reading quests${CONFIG.OrbOnly ? " (Orb payouts only)" : ""}`);
			const data = await retry(() => api.get("/quests/@me"));
			const all = Array.isArray(data?.quests) ? data.quests : [];
			say("info", `${all.length} quest(s) available`);

			const wanted = selection(all);
			const pending = wanted.filter((entry) => !entry.complete);

			if (!wanted.length) {
				state.running = false;
				toast("Orb Quest Filler: no quests to run");
				return state;
			}

			// complete quests only need redeeming
			const alreadyDone = wanted.filter((entry) => entry.complete).map((entry) => entry.quest);
			for (const quest of alreadyDone) await redeem(quest).catch(() => {});

			const accepted = [];
			for (const entry of pending) {
				if (state.stopped) break;
				if (CONFIG.MaxQuests > 0 && accepted.length >= CONFIG.MaxQuests) break;
				const item = toItem(entry.quest);
				if (item.needed <= 0) {
					say("warn", `${item.name}: no target, skipping`);
					state.skipped += 1;
					continue;
				}
				if (await enroll(item)) accepted.push(item);
				else state.skipped += 1;
			}

			state.work = accepted;
			if (!state.work.length) {
				state.running = false;
				say("info", "nothing queued");
				toast("Orb Quest Filler: nothing queued — accept a quest in Discord first");
				return state;
			}

			const orbs = state.work.reduce((total, item) => total + (item.orbValue || 0), 0);
			say("info", `running ${state.work.length} quest(s), ~${orbs} orbs`);
			toast(`Orb Quest Filler: ${state.work.length} quest(s) running`);
			tick();
		} catch (error) {
			state.running = false;
			const message = String(error?.message ?? error);
			say("warn", `could not start: ${message}`);
			toast(`Orb Quest Filler: ${message}`);
		}
		return state;
	}

	function stop() {
		state.stopped = true;
		state.running = false;
		state.work = [];
		say("info", "stopped");
		toast("Orb Quest Filler: stopped");
	}

	// ============================================================ wiring

	globalThis.orbQuest = {
		run,
		stop,
		state,
		config: CONFIG,
		// read-only helpers, handy from the Sunbird console
		preview: async () => {
			const data = await api.get("/quests/@me");
			const all = Array.isArray(data?.quests) ? data.quests : [];
			return all.map((quest) => ({
				id: quest.id,
				name: questNameOf(quest),
				task: taskNameOf(quest),
				orbs: orbPayout(quest),
				enrolled: isEnrolled(quest),
				complete: isComplete(quest),
				claimed: isClaimed(quest),
				progress: `${progressOf(quest, taskNameOf(quest))}/${targetOf(quest, taskNameOf(quest))}`,
				expires: pick(configOf(quest), "expires_at", "expiresAt"),
			}));
		},
	};

	// everything that can nudge progress mid-run
	for (const event of [
		"messageCreate", "messageUpdate", "typingStart", "presenceUpdate",
		"voiceStateUpdate", "channelCreate", "channelUpdate", "guildCreate",
		"guildUpdate", "relationshipUpdate", "guildMemberAdd", "guildMemberUpdate",
		"messageReactionAdd", "messageReactionRemove", "questsUserStatusUpdate",
	]) {
		const signature = phoenix.gateway?.[event];
		if (signature) {
			try {
				phoenix.on(signature, tick);
			} catch {
				/* an unknown event name must not stop the plugin */
			}
		}
	}
	try {
		phoenix.gateway?.onSend?.(1, tick);
	} catch {
		/* older builds do not expose onSend */
	}
	try {
		phoenix.ui?.onEvent?.("press", tick);
	} catch {
		/* same */
	}

	// periodic self-check, so a quiet gateway still makes progress
	const driver = setInterval(() => {
		if (!state.work.length || state.stopped) return;
		tick();
	}, Math.max(CONFIG.VideoIntervalMs, CONFIG.HeartbeatMs) + 2000);
	if (typeof driver?.unref === "function") driver.unref();

	if (!globalThis.__ORBQUEST_NO_AUTORUN) void run();
})();
