// ==UserScript==
// @name         AskeLadds OC Planner Recommendations
// @namespace    https://askeladds.local/oc-planner
// @version      0.2.83
// @description  Inline personal OC recommendations on Torn's organized crimes page.
// @author       AskeLadds
// @downloadURL  https://raw.githubusercontent.com/Grussniffer/askelads-oc-planner/main/oc-planner-recommendations.user.js
// @updateURL    https://raw.githubusercontent.com/Grussniffer/askelads-oc-planner/main/oc-planner-recommendations.meta.js
// @match        https://www.torn.com/factions.php*
// @match        https://torn.com/factions.php*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      api.torn.com
// @connect      backend.grusmedia.no
// @connect      askelads.grusmedia.no
// @noframes
// ==/UserScript==

(() => {
	"use strict";

	const BACKEND_BASE_URL = "https://backend.grusmedia.no";
	const SCRIPT_VERSION = "0.2.83";
	const PAYLOAD_CACHE_VERSION = 15;
	const PLANNING_TURN_SECONDS = 24 * 3600;
	const DEFAULT_PLANNING_QUEUE_LIMIT_HOURS = 48;
	const DEFAULT_PLANNING_QUEUE_WARNING_HOURS = 24;
	const MAX_PLANNING_QUEUE_LIMIT_HOURS = 240;
	const QUEUE_LOCK_ATTRIBUTE = "data-ocp-queue-locked";
	const CPR_LOCK_ATTRIBUTE = "data-ocp-cpr-locked";
	const ROLE_NOTICE_ATTRIBUTE = "data-ocp-role-notice";

	const STORAGE_KEY = "askeladds_oc_planner_api_key";
	const PROFILE_STORAGE_KEY = "askeladds_oc_planner_profile";
	const PAYLOAD_STORAGE_KEY = "askeladds_oc_planner_member_payload";
	const SCRIPT_ACCESS_STORAGE_KEY = "askeladds_oc_planner_script_access";
	const COLLAPSED_STORAGE_KEY = "askeladds_oc_planner_collapsed";
	const SORT_STORAGE_KEY = "askeladds_oc_planner_sort";
	const SORT_OPTIONS = [
		["joinable", "Joinable first, shortest wait"],
		["native", "Torn's order"],
		["planning", "Shortest planning"],
		["tier-desc", "Highest tier first"],
		["tier-asc", "Lowest tier first"],
	];
	const normalizeSortMode = value => SORT_OPTIONS.some(([mode]) => mode === value) ? value : "joinable";
	const PANEL_ID = "askeladds-oc-planner-panel";
	const IN_PAGE_CRIME_ID_SELECTOR =
		"[data-crime-id], [data-crimeid], [data-oc-id], a[href*='crimeId'], a[href*='crimeID']";
	const JOIN_CUE_BADGE_CLASS = "askeladds-oc-planner-join-cue";
	const CPR_ELIGIBLE_ROLE_CLASS = "askeladds-oc-planner-role-cpr-eligible";
	const CPR_BLOCKED_ROLE_CLASS = "askeladds-oc-planner-role-cpr-blocked";
	const QUEUE_FULL_ROLE_CLASS = "askeladds-oc-planner-role-queue-full";
	const QUEUE_WARNING_ROLE_CLASS = "askeladds-oc-planner-role-queue-warning";
	const QUEUE_FALLBACK_ROLE_CLASS = "askeladds-oc-planner-role-queue-fallback";
	const ROLE_STATE_CLASSES = [CPR_ELIGIBLE_ROLE_CLASS, CPR_BLOCKED_ROLE_CLASS, QUEUE_FULL_ROLE_CLASS, QUEUE_WARNING_ROLE_CLASS, QUEUE_FALLBACK_ROLE_CLASS];
	const REQUEST_TIMEOUT_MS = 60000;
	const AUTO_REFRESH_MS = 5 * 60 * 1000;
	const ACTIVE_REFRESH_MS = 60 * 1000;
	const PROFILE_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
	const SCRIPT_ACCESS_INTERVAL_MS = 6 * 60 * 60 * 1000;
	const isTornPda =
		typeof window.PDA_httpGet === "function" ||
		typeof window.PDA_httpPost === "function";

	const storage = {
		get(key, fallback = "") {
			if (typeof GM_getValue === "function") return GM_getValue(key, fallback);
			const value = window.localStorage?.getItem(key);
			return value === null || value === undefined ? fallback : value;
		},
		set(key, value) {
			if (typeof GM_setValue === "function") {
				GM_setValue(key, value);
				return;
			}
			window.localStorage?.setItem(key, String(value));
		},
		remove(key) {
			if (typeof GM_deleteValue === "function") {
				GM_deleteValue(key);
				return;
			}
			window.localStorage?.removeItem(key);
		},
	};

	const addStyle = (css) => {
		if (typeof GM_addStyle === "function") {
			GM_addStyle(css);
			return;
		}
		const style = document.createElement("style");
		style.textContent = css;
		(document.head || document.documentElement).appendChild(style);
	};

	const registerMenuCommand = (name, callback) => {
		if (typeof GM_registerMenuCommand === "function") {
			GM_registerMenuCommand(name, callback);
		}
	};
	const savedCollapsedPreference = String(storage.get(COLLAPSED_STORAGE_KEY, "") || "");
	const initialCollapsed = savedCollapsedPreference
		? savedCollapsedPreference === "1"
		: !!String(storage.get(STORAGE_KEY, "") || "").trim();

	const state = {
		profile: null,
		lastPlanner: null,
		lastPayload: null,
		lastCheckedAt: 0,
		lastAttemptAt: 0,
		snapshotRevision: "",
		latestScriptVersion: "",
		scriptInstallUrl: "",
		usingCachedPayload: false,
		requestVersion: 0,
		loading: false,
		error: "",
		progress: "",
		autoRefreshTimer: undefined,
		active: false,
		collapsed: initialCollapsed,
		sortMode: normalizeSortMode(storage.get(SORT_STORAGE_KEY, "joinable")),
		disclosureOpen: false,
		flexibleOpen: false,
		pendingHighlight: null,
		lastHighlightRecommendation: null,
		targetFeedback: null,
		takenRecommendationKeys: new Set(),
		highlightObserver: null,
		highlightRetryQueued: false,
		pageObserver: null,
		domSyncTimer: undefined,
	};

	let lastRenderedMarkup = "";
	const joinNotices = new Map();
	const paintedRoles = new Map();
	const visibleQueueObservations = new WeakMap();
	const sortingStyles = new Map();
	const isForegroundOcView = () => document.visibilityState === "visible" && (isTornPda || document.hasFocus());
	let effectiveQueueLocks = new Map();
	let effectiveQueueWarnings = new Map();
	let effectiveJoinedPlanningDoneAt = new Map();
	let queueFallbackRoles = new Map();
	let queueUnlockTimer;
	let liveCprView;
	const getEffectivePayload = () => liveCprView && liveCprView.source === state.lastPayload
		? liveCprView.payload : state.lastPayload;

	addStyle(`
		[${QUEUE_LOCK_ATTRIBUTE}], [${CPR_LOCK_ATTRIBUTE}] {
			filter: grayscale(1);
			opacity: .56;
			cursor: not-allowed !important;
		}
		.ocp-queue-reason, .ocp-cpr-reason, .ocp-queue-fallback-reason, .ocp-eligible-reason, .ocp-queue-warning-reason {
			display: block;
			padding: 4px 6px;
			border-top: 1px solid var(--ocp-role-border, #b95858);
			color: #ffe7e7;
			font: 700 11px/1.25 Arial, sans-serif;
			text-align: center;
			overflow-wrap: anywhere;
			white-space: pre-line;
			font-variant-numeric: tabular-nums;
		}
		#${PANEL_ID} {
			box-sizing: border-box;
			position: relative;
			width: 100%;
			min-width: 0;
			margin: 8px 0;
			clear: both;
			font: 12px/1.35 Arial, Helvetica, sans-serif;
			color: #f1e8d7;
			background:
				linear-gradient(145deg, rgba(31, 23, 14, 0.97), rgba(9, 8, 7, 0.98) 58%),
				#0d0b09;
			border: 0;
			border-radius: 0;
			box-shadow: none;
			overflow: hidden;
		}
		#${PANEL_ID}.collapsed .ocp-body {
			display: none;
		}
		#${PANEL_ID}.collapsed .ocp-header {
			border-bottom: 0;
		}
		#${PANEL_ID} * {
			box-sizing: border-box;
		}
		#${PANEL_ID} [hidden] {
			display: none !important;
		}
		#${PANEL_ID} button,
		#${PANEL_ID} input {
			font: inherit;
		}
		#${PANEL_ID} .ocp-header {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			padding: 7px 8px;
			background: linear-gradient(180deg, #383838, #232323);
			border-bottom: 1px solid #5c4318;
			touch-action: auto;
		}
		#${PANEL_ID} .ocp-title {
			border: 0;
			background: none;
			padding: 3px 0;
			text-align: left;
			cursor: pointer;
			min-width: 0;
			flex: 0 1 auto;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
			font-weight: 700;
			font-size: 13px;
			letter-spacing: 0;
			color: #f4d990;
			text-shadow: 0 1px 0 #000;
		}
		#${PANEL_ID} .ocp-title-line {
			display: flex;
			align-items: center;
			gap: 4px;
			min-width: 0;
		}
		#${PANEL_ID} .ocp-version {
			flex: 0 0 auto;
			font-size: 9px;
			font-weight: 600;
			color: #8f8678;
		}
		#${PANEL_ID} .ocp-update-link {
			flex: 0 0 auto;
			border: 1px solid #9f741d;
			border-radius: 4px;
			padding: 1px 4px;
			font-size: 9px;
			font-weight: 700;
			line-height: 1.2;
			color: #ffe29a;
			background: rgba(112, 75, 10, 0.65);
			text-decoration: none;
		}
		#${PANEL_ID} .ocp-update-link:hover {
			filter: brightness(1.15);
		}
		#${PANEL_ID} .ocp-state-dot {
			width: 6px;
			height: 6px;
			flex: 0 0 6px;
			border-radius: 50%;
			background: #77736b;
			box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.08);
		}
		#${PANEL_ID} .ocp-state-dot.ready {
			background: #74bf68;
			box-shadow: 0 0 6px rgba(116, 191, 104, 0.58);
		}
		#${PANEL_ID} .ocp-state-dot.loading {
			background: #d3a33e;
		}
		#${PANEL_ID} .ocp-state-dot.error {
			background: #d96b5c;
		}
		#${PANEL_ID} .ocp-title-group {
			min-width: 0;
			flex: 1;
		}
		#${PANEL_ID} .ocp-target-feedback {
			display: block;
			margin-top: 1px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
			font-size: 10px;
			font-weight: 700;
			color: #e9cc87;
		}
		#${PANEL_ID} .ocp-target-feedback.found,
		#${PANEL_ID} .ocp-target-feedback.joined {
			color: #aee3a5;
		}
		#${PANEL_ID} .ocp-target-feedback.filled,
		#${PANEL_ID} .ocp-target-feedback.missing {
			color: #ffb7a9;
		}
		#${PANEL_ID} .ocp-actions {
			display: flex;
			align-items: center;
			gap: 6px;
			flex-wrap: wrap;
			justify-content: flex-end;
		}
		#${PANEL_ID} .ocp-sort-control {
			display: inline-flex;
			align-items: center;
			gap: 4px;
			font: 11px Arial, sans-serif;
			color: #d8d8d0;
		}
		#${PANEL_ID} .ocp-sort {
			width: min(185px, 39vw);
			min-width: 112px;
			padding: 4px 2px;
			border: 1px solid #65715d;
			border-radius: 4px;
			background: #1c231d;
			color: #f3f0e8;
			font: 11px Arial, sans-serif;
		}
		#${PANEL_ID} .ocp-sort:focus-visible {
			outline: 2px solid #a7ee9f;
			outline-offset: 2px;
		}
		#${PANEL_ID} .ocp-highlight-again {
			padding: 3px 5px;
			font-weight: 700;
			line-height: 1;
		}
		#${PANEL_ID} .ocp-highlight-stop {
			padding: 3px 5px;
			font-weight: 700;
			line-height: 1;
		}
		#${PANEL_ID} .ocp-icon-button,
		#${PANEL_ID} .ocp-button {
			border: 1px solid #4d5860;
			background: linear-gradient(180deg, #2c3338, #171b1f);
			color: #f3f0e8;
			border-radius: 6px;
			cursor: pointer;
			font-weight: 700;
			box-shadow: 0 1px 0 rgba(255, 255, 255, 0.07) inset;
		}
		#${PANEL_ID} .ocp-icon-button {
			width: 22px;
			height: 22px;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			padding: 0;
		}
		#${PANEL_ID} .ocp-button {
			padding: 4px 6px;
		}
		#${PANEL_ID} .ocp-icon-button:hover,
		#${PANEL_ID} .ocp-button:hover {
			filter: brightness(1.1);
		}
		#${PANEL_ID} .ocp-button.primary {
			border-color: #9f741d;
			background: linear-gradient(180deg, #8b661f, #49300b);
			color: #fff4d7;
		}
		#${PANEL_ID} .ocp-button.danger {
			border-color: #7a3035;
			background: linear-gradient(180deg, #6a2c30, #351015);
			color: #ffe5e5;
		}
		#${PANEL_ID} .ocp-body {
			padding: 8px;
		}
		#${PANEL_ID} button:focus-visible,
		#${PANEL_ID} a:focus-visible {
			outline: 2px solid #f4d990;
			outline-offset: 2px;
		}
		#${PANEL_ID} .ocp-row {
			display: flex;
			gap: 5px;
			margin-top: 5px;
		}
		#${PANEL_ID} .ocp-toolbar {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			align-items: center;
			gap: 4px;
			margin-top: 0;
		}
		#${PANEL_ID} .ocp-toolbar-status {
			min-width: 0;
			border: 1px solid #4a3718;
			background: rgba(12, 11, 9, 0.78);
			color: #d9caa9;
			border-radius: 6px;
			padding: 3px 5px;
			font-size: 11px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
			text-align: right;
			box-shadow: 0 1px 0 rgba(255, 255, 255, 0.04) inset;
		}
		#${PANEL_ID} .ocp-row input {
			min-width: 0;
			flex: 1;
		}
		#${PANEL_ID} .ocp-input {
			width: 100%;
			border: 1px solid #4a3718;
			background: rgba(5, 5, 4, 0.78);
			color: #f1e8d7;
			border-radius: 8px;
			padding: 6px;
		}
		#${PANEL_ID} .ocp-muted {
			color: #b7ad9e;
		}
		#${PANEL_ID} .ocp-error {
			margin-top: 6px;
			color: #ffdada;
			background: rgba(64, 18, 22, 0.76);
			border: 1px solid #7a3035;
			border-radius: 8px;
			padding: 6px;
		}
		#${PANEL_ID} .ocp-status {
			margin-top: 6px;
			color: #bee9b8;
		}
		#${PANEL_ID} .ocp-status-line {
			display: flex;
			align-items: center;
			flex-wrap: wrap;
			gap: 4px 6px;
			margin-top: 6px;
		}
		#${PANEL_ID} .ocp-pill {
			display: inline-flex;
			align-items: center;
			border: 1px solid #6d531f;
			background: rgba(61, 42, 12, 0.72);
			color: #f2d890;
			border-radius: 7px;
			padding: 2px 5px;
			font-size: 11px;
		}
		#${PANEL_ID} .ocp-card {
			margin-top: 5px;
			padding: 6px;
			border: 1px solid #443319;
			background: rgba(18, 15, 11, 0.78);
			border-radius: 8px;
		}
		#${PANEL_ID} .ocp-card.next {
			border-color: #618f50;
			background: linear-gradient(180deg, rgba(23, 48, 24, 0.86), rgba(14, 27, 15, 0.86));
		}
		#${PANEL_ID} .ocp-card.plan {
			padding: 0;
			border: 0;
			background: transparent;
		}
		#${PANEL_ID} .ocp-card.plan.next {
			background: transparent;
		}
		#${PANEL_ID} .ocp-plan-box {
			margin-top: 4px;
			padding: 5px 6px;
			border: 1px solid #443319;
			background: rgba(18, 15, 11, 0.78);
			border-radius: 7px;
		}
		#${PANEL_ID} .ocp-plan-box.current {
			background: rgba(12, 12, 11, 0.76);
		}
		#${PANEL_ID} .ocp-plan-box.next {
			border-color: #618f50;
			background: linear-gradient(180deg, rgba(23, 48, 24, 0.86), rgba(14, 27, 15, 0.86));
		}
		#${PANEL_ID} .ocp-card-link {
			display: inline-flex;
			align-items: center;
			justify-content: space-between;
			gap: 5px;
			margin-top: 4px;
			width: 100%;
			border: 1px solid #65a25d;
			background: linear-gradient(180deg, #315d35, #17361e);
			color: #f2fff1;
			padding: 5px 6px;
			text-decoration: none;
			font-weight: 700;
			border-radius: 6px;
			box-shadow: 0 1px 0 rgba(255, 255, 255, 0.08) inset;
		}
		#${PANEL_ID} .ocp-plan-box.ocp-card-link {
			display: block;
			margin-top: 4px;
			border-radius: 7px;
		}
		#${PANEL_ID} .ocp-next-head {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 5px;
		}
		#${PANEL_ID} .ocp-card-link:hover {
			filter: brightness(1.1);
		}
		#${PANEL_ID} .ocp-compact-line {
			display: grid;
			grid-template-columns: 64px minmax(0, 1fr);
			align-items: baseline;
			gap: 6px;
			margin-top: 2px;
		}
		#${PANEL_ID} .ocp-line-label {
			color: #b7ad9e;
			font-weight: 700;
			font-size: 11px;
			text-transform: uppercase;
		}
		#${PANEL_ID} .ocp-line-value {
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-next-main {
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-next-meta {
			flex: 0 0 auto;
			color: #d8f4cf;
			font-size: 11px;
			font-weight: 700;
		}
		#${PANEL_ID} .ocp-mini-meta {
			display: flex;
			flex-wrap: wrap;
			gap: 3px 7px;
			margin-top: 4px;
			color: #b7ad9e;
			font-size: 11px;
		}
		#${PANEL_ID} .ocp-cpr-overview {
			margin-top: 5px;
			padding: 5px 6px;
			border: 1px solid #618f50;
			border-radius: 7px;
			background: linear-gradient(180deg, rgba(23, 48, 24, 0.86), rgba(14, 27, 15, 0.86));
		}
		#${PANEL_ID} .ocp-cpr-summary {
			display: flex;
			align-items: baseline;
			gap: 6px;
			min-width: 0;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-cpr-mode {
			color: #f1e8d7;
			font-weight: 700;
		}
		#${PANEL_ID} .ocp-cpr-counts {
			display: flex;
			align-items: baseline;
			gap: 5px;
			min-width: 0;
			color: #b7ad9e;
			font-size: 11px;
		}
		#${PANEL_ID} .ocp-cpr-counts strong {
			color: #b8efa7;
		}
		#${PANEL_ID} .ocp-cpr-rule {
			display: flex;
			align-items: center;
			gap: 4px;
			margin-top: 2px;
			color: #c7d8c1;
			font-size: 10px;
			line-height: 1.2;
		}
		#${PANEL_ID} .ocp-cpr-swatch {
			width: 8px;
			height: 8px;
			flex: 0 0 8px;
			border: 1px solid #a7ee9f;
			border-radius: 2px;
			background: #4f9b49;
			box-shadow: 0 0 5px rgba(118, 210, 109, 0.68);
		}
		#${PANEL_ID} .ocp-cpr-warning {
			margin-top: 4px;
			padding-top: 4px;
			border-top: 1px solid rgba(97, 143, 80, 0.42);
		}
		#${PANEL_ID} .ocp-cpr-warning .ocp-flexible-note {
			margin: 0;
		}
		.${CPR_ELIGIBLE_ROLE_CLASS} {
			--ocp-role-bg: #285632;
			--ocp-role-head: #34663d;
			--ocp-role-border: #75bd79;
		}
		.${CPR_BLOCKED_ROLE_CLASS}, .${QUEUE_FULL_ROLE_CLASS} {
			--ocp-role-bg: #632e32;
			--ocp-role-head: #79373b;
			--ocp-role-border: #d5787d;
		}
		.${QUEUE_FALLBACK_ROLE_CLASS} {
			--ocp-role-bg: #564324;
			--ocp-role-head: #69512a;
			--ocp-role-border: #ceaa63;
		}
		.${QUEUE_WARNING_ROLE_CLASS} {
			--ocp-role-bg: #51491f;
			--ocp-role-head: #655a27;
			--ocp-role-border: #d6c263;
		}
		.ocp-eligible-reason { color: #ddffdf; }
		.ocp-queue-warning-reason { color: #fff2b5; }
		.ocp-queue-fallback-reason { color: #ffe1a4; }
		:is(.${ROLE_STATE_CLASSES.join(", .")}) {
			background: var(--ocp-role-bg) !important;
			color: #fff;
			box-shadow: inset 0 0 0 1px var(--ocp-role-border) !important;
			border-radius: 6px;
		}
		:is(.${ROLE_STATE_CLASSES.join(", .")}) > :is([class*="slotHeader"], [class*="SlotHeader"]) {
			background: var(--ocp-role-head) !important;
			color: #fff;
		}
		:is(.${ROLE_STATE_CLASSES.join(", .")}) > :is([class*="slotBody"], [class*="SlotBody"]) {
			background: var(--ocp-role-bg) !important;
			color: #fff;
		}
		.askeladds-oc-planner-role-highlight {
			outline: 3px solid #ffd166 !important;
			box-shadow: 0 0 0 3px rgba(255, 209, 102, 0.26), 0 0 18px rgba(255, 209, 102, 0.5) !important;
		}
		.askeladds-oc-planner-role-highlight.askeladds-oc-planner-role-filled {
			outline-color: #ff806f !important;
			box-shadow: 0 0 0 3px rgba(255, 128, 111, 0.24), 0 0 18px rgba(255, 128, 111, 0.48) !important;
		}
		.${JOIN_CUE_BADGE_CLASS} {
			display: inline-flex;
			align-items: center;
			max-width: min(340px, 65vw);
			margin-left: 7px;
			padding: 2px 6px;
			border: 1px solid #b88725;
			border-radius: 5px;
			background: rgba(61, 42, 12, 0.94);
			color: #ffe1a0;
			font: 700 11px/1.2 Arial, Helvetica, sans-serif;
			vertical-align: middle;
			white-space: normal;
			cursor: help;
			pointer-events: auto;
			user-select: none;
		}
		.${JOIN_CUE_BADGE_CLASS}.opening {
			border-color: #6f8fb5;
			background: rgba(18, 39, 61, 0.94);
			color: #cde4ff;
		}
		.${JOIN_CUE_BADGE_CLASS}.found,
		.${JOIN_CUE_BADGE_CLASS}.joined {
			border-color: #5d9b54;
			background: rgba(22, 55, 24, 0.94);
			color: #c9f3c1;
		}
		.${JOIN_CUE_BADGE_CLASS}.filled,
		.${JOIN_CUE_BADGE_CLASS}.missing {
			border-color: #a54e43;
			background: rgba(65, 24, 20, 0.95);
			color: #ffc4b9;
		}
		#${PANEL_ID} .ocp-card.need-more {
			border-color: #8d6c25;
			background: rgba(49, 35, 10, 0.78);
		}
		#${PANEL_ID} .ocp-card.no-plan {
			border-color: #6d531f;
			background: linear-gradient(180deg, rgba(47, 36, 17, 0.82), rgba(22, 18, 12, 0.82));
		}
		#${PANEL_ID} .ocp-card-title {
			font-weight: 700;
			font-size: 13px;
			margin-bottom: 3px;
		}
		#${PANEL_ID} .ocp-card-heading {
			display: flex;
			flex-wrap: wrap;
			align-items: baseline;
			gap: 2px 6px;
		}
		#${PANEL_ID} .ocp-card-heading .ocp-muted {
			overflow-wrap: anywhere;
		}
		#${PANEL_ID} .ocp-grid {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 2px 8px;
			margin-top: 5px;
		}
		#${PANEL_ID} .ocp-label {
			color: #b7ad9e;
		}
		#${PANEL_ID} .ocp-value {
			text-align: right;
			overflow-wrap: anywhere;
		}
		#${PANEL_ID} .ocp-stat-row {
			display: flex;
			flex-wrap: wrap;
			gap: 3px 8px;
			margin-top: 4px;
		}
		#${PANEL_ID} .ocp-stat {
			display: inline-flex;
			gap: 3px;
			min-width: 0;
			white-space: normal;
		}
		#${PANEL_ID} .ocp-stat-label {
			color: #b7ad9e;
			flex: 0 0 auto;
		}
		#${PANEL_ID} .ocp-stat-value {
			color: #f1e8d7;
			overflow-wrap: anywhere;
		}
		#${PANEL_ID} .ocp-team {
			display: block;
			margin-top: 5px;
		}
		#${PANEL_ID} .ocp-team-title {
			display: flex;
			align-items: baseline;
			justify-content: space-between;
			gap: 5px;
			color: #b7ad9e;
			font-weight: 700;
			margin-bottom: 3px;
		}
		#${PANEL_ID} .ocp-team-summary {
			min-width: 0;
			text-align: right;
			font-size: 10px;
			font-weight: 400;
			color: #c8beae;
		}
		#${PANEL_ID} .ocp-team-chips {
			display: grid;
			grid-template-columns: repeat(3, minmax(0, 1fr));
			gap: 3px;
		}
		#${PANEL_ID} .ocp-team-chip {
			display: block;
			min-width: 0;
			border: 1px solid #42321a;
			background: rgba(9, 10, 10, 0.72);
			border-radius: 5px;
			padding: 2px 4px;
			overflow: hidden;
		}
		#${PANEL_ID} .ocp-team-chip.you {
			border-color: #69a45d;
			background: rgba(25, 48, 23, 0.78);
		}
		#${PANEL_ID} .ocp-team-chip.current {
			border-color: #8d6c25;
		}
		#${PANEL_ID} .ocp-team-chip.forced {
			border-color: #b88725;
			background: rgba(60, 39, 8, 0.78);
		}
		#${PANEL_ID} .ocp-team-chip.open {
			border-style: dashed;
			background: rgba(8, 8, 8, 0.42);
		}
		#${PANEL_ID} .ocp-chip-slot {
			display: block;
			color: #b7ad9e;
			font-size: 10px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-chip-member {
			display: block;
			color: #f1e8d7;
			font-size: 11px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-team-chip.you .ocp-chip-member {
			color: #baf0ad;
			font-weight: 700;
		}
		#${PANEL_ID} .ocp-chip-flag {
			display: inline-flex;
			color: #d5c8b4;
			font-size: 10px;
			font-weight: 700;
			text-transform: uppercase;
		}
		#${PANEL_ID} .ocp-chip-flags {
			display: flex;
			flex-wrap: wrap;
			gap: 2px 4px;
		}
		#${PANEL_ID} .ocp-chip-flag.joined {
			color: #aee3a5;
		}
		#${PANEL_ID} .ocp-chip-flag.forced {
			color: #ffd98b;
		}
		#${PANEL_ID} .ocp-chip-flag.open {
			color: #aaa39a;
		}
		#${PANEL_ID} .ocp-flexible {
			margin-top: 6px;
			border: 1px solid #765a22;
			border-radius: 7px;
			background: rgba(38, 28, 9, 0.62);
			overflow: hidden;
		}
		#${PANEL_ID} .ocp-flexible summary {
			cursor: pointer;
			padding: 6px;
			font-weight: 700;
			color: #f0d48d;
		}
		#${PANEL_ID} .ocp-cpr-details summary {
			padding: 5px 6px;
		}
		#${PANEL_ID} .ocp-flexible-body {
			padding: 0 6px 6px;
		}
		#${PANEL_ID} .ocp-flexible-note {
			margin-bottom: 4px;
			font-size: 11px;
		}
		#${PANEL_ID} .ocp-flexible-item {
			padding: 5px 0;
			border-top: 1px solid rgba(118, 90, 34, 0.58);
		}
		#${PANEL_ID} .ocp-flexible-item:first-of-type {
			border-top: 0;
		}
		#${PANEL_ID} .ocp-cpr-crime-link {
			display: block;
		}
		#${PANEL_ID} .ocp-cpr-crime-head {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 6px;
		}
		#${PANEL_ID} .ocp-cpr-crime-name {
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-cpr-role-row {
			display: flex;
			align-items: center;
			gap: 4px;
			margin-top: 4px;
			overflow-x: auto;
			padding-bottom: 2px;
			scrollbar-width: thin;
		}
		#${PANEL_ID} .ocp-cpr-role-chip {
			display: inline-flex;
			align-items: baseline;
			gap: 4px;
			flex: 0 0 auto;
			padding: 2px 5px;
			border: 1px solid rgba(173, 214, 157, 0.38);
			border-radius: 5px;
			background: rgba(9, 24, 11, 0.58);
			color: #e8f5e4;
			font-size: 10px;
			font-weight: 700;
			white-space: nowrap;
		}
		#${PANEL_ID} .ocp-cpr-role-chip strong {
			color: #b8efa7;
		}
		#${PANEL_ID} .ocp-cpr-role-requirement {
			color: #b7ad9e;
			font-weight: 400;
		}
		#${PANEL_ID} .ocp-cpr-link-meta {
			display: flex;
			justify-content: space-between;
			gap: 6px;
			margin-top: 3px;
			color: #c7d8c1;
			font-size: 10px;
			font-weight: 400;
		}
		#${PANEL_ID} .ocp-disclosure {
			margin-top: 8px;
			border: 1px solid #4a3718;
			background: rgba(13, 12, 10, 0.8);
			color: #f1e8d7;
			border-radius: 8px;
			overflow: hidden;
		}
		#${PANEL_ID} .ocp-disclosure summary {
			cursor: pointer;
			padding: 8px;
			color: #f2d890;
			font-weight: 700;
		}
		#${PANEL_ID} .ocp-disclosure table {
			width: 100%;
			border-collapse: collapse;
			font-size: 12px;
			background: rgba(7, 7, 6, 0.72);
		}
		#${PANEL_ID} .ocp-disclosure th,
		#${PANEL_ID} .ocp-disclosure td {
			border-top: 1px solid #3b2c17;
			padding: 6px;
			text-align: left;
			vertical-align: top;
			color: #f1e8d7;
		}
		#${PANEL_ID} .ocp-disclosure th {
			width: 38%;
			color: #cdbb98;
			font-weight: 700;
		}
		#${PANEL_ID} .ocp-privacy-actions {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 5px;
			justify-content: flex-end;
			padding: 6px;
			border-top: 1px solid #3b2c17;
		}
		@media (max-width: 520px) {
			.${JOIN_CUE_BADGE_CLASS} {
				max-width: 52vw;
				padding: 2px 5px;
				font-size: 10px;
			}
			#${PANEL_ID} {
				font-size: 11px;
			}
			#${PANEL_ID} .ocp-header {
				min-height: 34px;
				padding: 4px 6px;
			}
			#${PANEL_ID} .ocp-icon-button {
				width: 26px;
				height: 26px;
				font-size: 14px;
			}
			#${PANEL_ID} .ocp-body {
				padding: 8px;
			}
			#${PANEL_ID} .ocp-row {
				gap: 5px;
				margin-top: 6px;
			}
			#${PANEL_ID} .ocp-toolbar {
				grid-template-columns: auto minmax(0, 1fr);
			}
			#${PANEL_ID} .ocp-button {
				padding: 6px 7px;
			}
			#${PANEL_ID} .ocp-input {
				padding: 7px;
			}
			#${PANEL_ID} .ocp-card {
				margin-top: 7px;
				padding: 7px;
			}
			#${PANEL_ID} .ocp-cpr-overview {
				padding: 5px 6px;
			}
			#${PANEL_ID} .ocp-team-chips {
				grid-template-columns: repeat(2, minmax(0, 1fr));
			}
			#${PANEL_ID} .ocp-grid {
				grid-template-columns: 1fr;
				gap: 2px;
			}
			#${PANEL_ID} .ocp-value {
				text-align: left;
			}
			#${PANEL_ID} .ocp-disclosure summary {
				padding: 6px;
			}
			#${PANEL_ID} .ocp-disclosure th,
			#${PANEL_ID} .ocp-disclosure td {
				padding: 5px;
			}
		}
	`);

	registerMenuCommand("OC Planner: refresh", () => refreshRecommendations(true));
	registerMenuCommand("OC Planner: forget API key", () => {
		stopHighlightLock();
		state.requestVersion += 1;
		state.loading = false;
		storage.remove(STORAGE_KEY);
		storage.remove(PROFILE_STORAGE_KEY);
		storage.remove(PAYLOAD_STORAGE_KEY);
		state.profile = null;
		state.lastPlanner = null;
		state.lastPayload = null;
		state.lastCheckedAt = 0;
		state.lastAttemptAt = 0;
		state.snapshotRevision = "";
		state.usingCachedPayload = false;
		state.takenRecommendationKeys.clear();
		state.targetFeedback = null;
		state.flexibleOpen = false;
		state.error = "";
		state.progress = "";
		state.disclosureOpen = false;
		render();
	});

	const escapeHtml = (value) =>
		String(value ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#039;");

	const compareVersions = (left, right) => {
		const parts = (value) => String(value || "")
			.replace(/^v/i, "")
			.split(/[.+-]/)
			.slice(0, 3)
			.map((part) => Number(part) || 0);
		const leftParts = parts(left);
		const rightParts = parts(right);
		for (let index = 0; index < 3; index += 1) {
			const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
			if (difference) return difference;
		}
		return 0;
	};

	const scriptUpdateAvailable = () =>
		!!state.latestScriptVersion && compareVersions(SCRIPT_VERSION, state.latestScriptVersion) < 0;

	const getBackendBaseUrl = () => BACKEND_BASE_URL.replace(/\/+$/, "");

	const getBackendHttpBaseUrl = () => getBackendBaseUrl().replace(/\/ws$/i, "");

	const getBackendApiUrl = (path) => {
		const base = getBackendHttpBaseUrl();
		if (!base || /YOUR_BACKEND_HOST/i.test(base)) {
			throw new Error("Backend URL is not configured in the userscript.");
		}
		return `${base}${path.startsWith("/") ? path : `/${path}`}`;
	};

	const normalizeHttpResponse = (response) => {
		if (typeof response === "string") {
			return {
				status: 200,
				responseHeaders: "content-type: application/json",
				responseText: response,
			};
		}
		if (response && typeof response === "object" && !("responseText" in response) && !("status" in response)) {
			return {
				status: 200,
				responseHeaders: "content-type: application/json",
				responseText: JSON.stringify(response),
			};
		}
		return response || {};
	};

	const sendHttpRequest = (options) => {
		const method = (options.method || "GET").toUpperCase();
		if (typeof GM_xmlhttpRequest === "function") {
			return GM_xmlhttpRequest(options);
		}
		if (isTornPda && method === "GET" && typeof window.PDA_httpGet === "function") {
			window.PDA_httpGet(options.url)
				.then((response) => options.onload?.(normalizeHttpResponse(response)))
				.catch((error) => options.onerror?.(error));
			return undefined;
		}
		if (isTornPda && method === "POST" && typeof window.PDA_httpPost === "function") {
			window.PDA_httpPost(options.url, options.headers || {}, options.data || "")
				.then((response) => options.onload?.(normalizeHttpResponse(response)))
				.catch((error) => options.onerror?.(error));
			return undefined;
		}
		window.fetch(options.url, {
			method,
			headers: options.headers || {},
			body: options.data,
			credentials: "omit",
		})
			.then(async (response) => {
				options.onload?.({
					status: response.status,
					responseHeaders: `content-type: ${response.headers.get("content-type") || ""}`,
					responseText: await response.text(),
				});
			})
			.catch((error) => options.onerror?.(error));
		return undefined;
	};

	const requestJson = (options) =>
		new Promise((resolve, reject) => {
			const timeoutId = window.setTimeout(
				() => reject(new Error(`${options.label || "Request"} timed out.`)),
				options.timeout || REQUEST_TIMEOUT_MS
			);
			sendHttpRequest({
				method: options.method || "GET",
				url: options.url,
				headers: options.headers || {},
				data: options.data,
				timeout: options.timeout || REQUEST_TIMEOUT_MS,
				onload: (response) => {
					window.clearTimeout(timeoutId);
					response = normalizeHttpResponse(response);
					const status = Number(response.status || 0);
					const contentType = String(response.responseHeaders || "")
						.split(/\r?\n/)
						.find((header) => /^content-type:/i.test(header))
						?.replace(/^content-type:\s*/i, "")
						.trim();
					if (status < 200 || status >= 300) {
						let errorPayload = null;
						try {
							errorPayload = JSON.parse(response.responseText || "null");
						} catch {}
						const detail = String(errorPayload?.error || errorPayload?.message || "").trim();
						const requestError = new Error(
							`${options.label || "Request"} failed with HTTP ${status}${detail ? `: ${detail}` : "."}`
						);
						requestError.status = status;
						requestError.code = String(errorPayload?.code || "");
						reject(requestError);
						return;
					}
					if (contentType && !/json/i.test(contentType)) {
						const preview = String(response.responseText || "")
							.replace(/\s+/g, " ")
							.slice(0, 120);
						reject(
							new Error(
								`${options.label || "Request"} expected JSON but got ${contentType}. The backend URL is probably routed to the frontend instead of the Express API. Response starts with: ${preview}`
							)
						);
						return;
					}
					try {
						resolve(JSON.parse(response.responseText || "null"));
					} catch {
						reject(new Error(`${options.label || "Request"} returned invalid JSON.`));
					}
				},
				onerror: () => {
					window.clearTimeout(timeoutId);
					reject(new Error(`${options.label || "Request"} failed. Check the URL and network access.`));
				},
				ontimeout: () => {
					window.clearTimeout(timeoutId);
					reject(new Error(`${options.label || "Request"} timed out.`));
				},
			});
		});

	const getProfileWithKey = async (key) => {
		const url = `https://api.torn.com/user/?selections=profile&key=${encodeURIComponent(key)}&timestamp=${Date.now()}`;
		let profile = await requestJson({ url, label: "Torn profile request" });
		if (profile?.error?.code === 16 || /access level/i.test(String(profile?.error?.error || ""))) {
			profile = await requestJson({
				url: `https://api.torn.com/user/?selections=&key=${encodeURIComponent(key)}&timestamp=${Date.now()}`,
				label: "Torn profile fallback request",
			});
		}
		if (profile?.error) {
			throw new Error(profile.error.error || "Torn API rejected this key.");
		}
		if (!profile?.player_id) {
			throw new Error("Torn API did not return a player profile for this key.");
		}
		return profile;
	};

	const getLatestPlanner = async (factionId, revision = "", force = false) => {
		const currentFactionId = String(factionId || "").trim();
		if (!currentFactionId) {
			throw new Error("Your Torn profile does not currently show a faction.");
		}
		const encodedFactionId = encodeURIComponent(currentFactionId);
		try {
			const params = new URLSearchParams({ timestamp: String(Date.now()) });
			if (!force && revision) params.set("revision", revision);
			const payload = await requestJson({
				url: getBackendApiUrl(`/api/v1/factions/${encodedFactionId}/oc-planner/bot-alerts?${params.toString()}`),
				label: "OC Planner snapshot request",
			});
			const recommendationPolicy = payload?.recommendationPolicy || {};
			const plannerRefreshRequired = recommendationPolicy.plannerRefreshRequired === true;
			const runtimeStatus = String(recommendationPolicy.runtimeStatus || "");
			const unchanged = payload?.notModified === true;
			const snapshotAvailable = unchanged
				? String(recommendationPolicy.snapshotSource || "") !== "missing"
				: !!payload?.planner;
			return {
				planner: payload?.planner || null,
				unchanged,
				revision: String(payload?.revision || revision || ""),
				scriptRelease: {
					latestVersion: String(payload?.scriptRelease?.latestVersion || ""),
					installUrl: String(payload?.scriptRelease?.installUrl || ""),
				},
				status: plannerRefreshRequired
					? runtimeStatus === "plan_failed"
						? "failed"
						: runtimeStatus === "plan_stale" ? "stale" : "refreshing"
					: snapshotAvailable ? "ready" : "missing",
				recommendationPolicy: {
					mode: recommendationPolicy.mode === "cpr" ? "cpr" : "plan",
					planningQueueByTier: recommendationPolicy.planningQueueByTier,
					planningQueueLimitHours: recommendationPolicy.planningQueueLimitHours,
					planningQueueWarningHours: recommendationPolicy.planningQueueWarningHours,
					allowPlanningQueueFallback: recommendationPolicy.allowPlanningQueueFallback === true,
					plannerGenerationEnabled: recommendationPolicy.plannerGenerationEnabled !== false,
					plannerRefreshRequired,
					updatedAt: recommendationPolicy.updatedAt || null,
					runtimeStatus,
					runtimeMessage: String(recommendationPolicy.runtimeMessage || ""),
					runtimeError: String(recommendationPolicy.runtimeError || ""),
					snapshotSource: String(recommendationPolicy.snapshotSource || ""),
					snapshotGeneratedAt: recommendationPolicy.snapshotGeneratedAt || null,
					cprSnapshotStatus: String(recommendationPolicy.cprSnapshotStatus || ""),
					cprSnapshotGeneratedAt: recommendationPolicy.cprSnapshotGeneratedAt || null,
					cprSnapshotError: String(recommendationPolicy.cprSnapshotError || ""),
					cprRequirements:
						recommendationPolicy.cprRequirements &&
						typeof recommendationPolicy.cprRequirements === "object"
							? recommendationPolicy.cprRequirements
							: {},
				},
			};
		} catch (error) {
			if (
				(Number(error?.status) === 401 || Number(error?.status) === 403) &&
				["AUTH_REQUIRED", "MODULE_DISABLED"].includes(String(error?.code || ""))
			) {
				return {
					planner: null,
					unchanged: false,
					revision: "",
					scriptRelease: {
						latestVersion: "",
						installUrl: "",
					},
					status: "unavailable",
					recommendationPolicy: {
						mode: "plan",
						plannerGenerationEnabled: true,
						plannerRefreshRequired: false,
						cprRequirements: {},
					},
				};
			}
			throw error;
		}
	};

	const getProfileFactionId = (profile) =>
		profile?.faction?.faction_id ||
		profile?.faction?.id ||
		profile?.faction_id ||
		"";

	const getPlannerFactionId = (profile) => String(getProfileFactionId(profile) || "").trim();

	const recordScriptAccess = async (profile, planner) => {
		const playerId = Number(profile?.player_id || 0);
		if (!playerId) return false;
		const factionId = getPlannerFactionId(profile);
		const payload = {
			playerId,
			name: profile?.name || "",
			factionId: getProfileFactionId(profile),
			scriptVersion: SCRIPT_VERSION,
			plannerGeneratedAt: planner?.generatedAt,
			plannerRunId: planner?.id,
		};
		try {
			await requestJson({
				method: "POST",
				url: getBackendApiUrl(`/api/v1/factions/${encodeURIComponent(factionId)}/oc-planner/script-access`),
				headers: { "Content-Type": "application/json" },
				data: JSON.stringify(payload),
				label: "OC Planner access check-in",
				timeout: 4000,
			});
			return true;
		} catch (error) {
			try {
				const params = new URLSearchParams();
				for (const [key, value] of Object.entries(payload)) {
					if (value === undefined || value === null || value === "") continue;
					params.set(key, String(value));
				}
				await requestJson({
					url: getBackendApiUrl(`/api/v1/factions/${encodeURIComponent(factionId)}/oc-planner/script-access?${params.toString()}`),
					label: "OC Planner access check-in fallback",
					timeout: 4000,
				});
				return true;
			} catch (fallbackError) {
				console.warn(
					"OC Planner access check-in failed:",
					fallbackError?.message || error?.message || fallbackError || error
				);
				return false;
			}
		}
	};

	const recordScriptAccessIfNeeded = async (profile, planner) => {
		const playerId = Number(profile?.player_id || 0);
		const factionId = getPlannerFactionId(profile);
		if (!playerId || !factionId) return;
		const signature = [
			SCRIPT_VERSION,
			factionId,
			playerId,
			planner?.id || "",
			planner?.generatedAt || "",
		].join(":");
		let previous = null;
		try {
			previous = JSON.parse(String(storage.get(SCRIPT_ACCESS_STORAGE_KEY, "") || "null"));
		} catch {
			previous = null;
		}
		const recordedAt = Number(previous?.recordedAt || 0);
		if (
			previous?.signature === signature &&
			Number.isFinite(recordedAt) &&
			Date.now() - recordedAt < SCRIPT_ACCESS_INTERVAL_MS
		) {
			return;
		}
		if (await recordScriptAccess(profile, planner)) {
			storage.set(
				SCRIPT_ACCESS_STORAGE_KEY,
				JSON.stringify({ signature, recordedAt: Date.now() })
			);
		}
	};

	const getStoredKey = () => String(storage.get(STORAGE_KEY, "") || "").trim();

	const saveStoredKey = (key) => {
		const trimmed = String(key || "").trim();
		if (trimmed) storage.set(STORAGE_KEY, trimmed);
	};

	const getKeyCacheId = (key) => {
		const value = String(key || "").trim();
		if (!value) return "";
		return `${value.length}:${value.slice(0, 4)}:${value.slice(-4)}`;
	};

	const getCachedProfile = (key) => {
		const keyCacheId = getKeyCacheId(key);
		if (!keyCacheId) return null;
		try {
			const cached = JSON.parse(String(storage.get(PROFILE_STORAGE_KEY, "") || ""));
			if (cached?.keyCacheId !== keyCacheId || !cached?.profile?.player_id) return null;
			const savedAt = Date.parse(String(cached.savedAt || ""));
			if (!Number.isFinite(savedAt) || Date.now() - savedAt > PROFILE_CACHE_MAX_AGE_MS) return null;
			return cached.profile;
		} catch {
			return null;
		}
	};

	const saveCachedProfile = (key, profile) => {
		if (!profile?.player_id) return;
		storage.set(
			PROFILE_STORAGE_KEY,
			JSON.stringify({
				keyCacheId: getKeyCacheId(key),
				profile,
				savedAt: new Date().toISOString(),
			})
		);
	};

	const clearCachedProfile = () => {
		storage.remove(PROFILE_STORAGE_KEY);
		state.profile = null;
	};

	const getCachedMemberPayload = (key) => {
		const keyCacheId = getKeyCacheId(key);
		if (!keyCacheId) return null;
		try {
			const cached = JSON.parse(String(storage.get(PAYLOAD_STORAGE_KEY, "") || ""));
			if (
				Number(cached?.schemaVersion) !== PAYLOAD_CACHE_VERSION ||
				cached?.keyCacheId !== keyCacheId ||
				!cached?.payload?.memberId
			) {
				return null;
			}
			return cached;
		} catch {
			return null;
		}
	};

	const saveCachedMemberPayload = (key, profile, payload, checkedAt, snapshotRevision = "") => {
		const factionId = getPlannerFactionId(profile);
		if (!key || !payload?.memberId || !factionId) return;
		try {
			storage.set(
				PAYLOAD_STORAGE_KEY,
				JSON.stringify({
					schemaVersion: PAYLOAD_CACHE_VERSION,
					keyCacheId: getKeyCacheId(key),
					memberId: payload.memberId,
					factionId,
					checkedAt,
					snapshotRevision: String(snapshotRevision || ""),
					payload,
				})
			);
		} catch (error) {
			console.warn("OC Planner member cache could not be saved:", error);
		}
	};

	const hydrateCachedMemberPayload = (key, profile) => {
		const cached = getCachedMemberPayload(key);
		if (!cached) return false;
		const memberId = Number(profile?.player_id || 0);
		const factionId = getPlannerFactionId(profile);
		if (
			!memberId ||
			!factionId ||
			Number(cached.memberId || cached.payload?.memberId || 0) !== memberId ||
			String(cached.factionId || "").trim() !== factionId
		) {
			clearCachedMemberPayload();
			return false;
		}
		state.lastPayload = { ...cached.payload, factionId };
		state.lastCheckedAt = Number(cached.checkedAt || 0);
		// A previous version cached only instance-specific eligibility. Keep its
		// guidance until the next scheduled check, then request the full saved snapshot.
		const needsCatalogue = cached.payload.cprMemberStatus === "ready" && !cached.payload.liveCprCatalogue;
		state.snapshotRevision = needsCatalogue ? "" : String(cached.snapshotRevision || "");
		state.usingCachedPayload = true;
		return true;
	};

	const clearCachedMemberPayload = () => {
		storage.remove(PAYLOAD_STORAGE_KEY);
		state.lastCheckedAt = 0;
		state.snapshotRevision = "";
		state.usingCachedPayload = false;
	};

	const isChallengePage = () => {
		const title = normalizeText(document.title);
		return (
			title.includes("just a moment") ||
			title.includes("checking your browser") ||
			!!document.querySelector(
				"#challenge-running, .cf-browser-verification, [id*='cf-challenge'], [class*='cf-challenge'], iframe[src*='challenges.cloudflare.com'], script[src*='challenges.cloudflare.com']"
			)
		);
	};

	const isOcCrimesPage = () => {
		if (isChallengePage()) return false;
		const url = new URL(window.location.href);
		let hash = url.hash.replace(/^#\/?/, "");
		// Torn/PDA can encode the entire fragment. Malformed escapes must not stop the script.
		if (!hash.includes("=")) {
			try { hash = decodeURIComponent(hash).replace(/^\//, ""); } catch {}
		}
		const hashParams = new URLSearchParams(hash);
		return (
			url.hostname.replace(/^www\./, "") === "torn.com" &&
			url.pathname === "/factions.php" &&
			url.searchParams.get("step") === "your" &&
			(hash ? hashParams.get("tab") : url.searchParams.get("tab")) === "crimes"
		);
	};

	const INLINE_SCOPE_SELECTOR = "#mainContainer, main, [role='main'], .content-wrapper";
	const OC_ROOT_SELECTOR = "#faction-crimes-root, #faction-crimes, [data-oc-root]";
	const getInlineMount = () => {
		const scope = document.querySelector(INLINE_SCOPE_SELECTOR);
		if (!scope || scope === document.body || scope === document.documentElement) return null;
		const root = scope.querySelector(OC_ROOT_SELECTOR) || findInPageCrimeBoard(scope);
		const content = scope.querySelector(".content-wrapper") || scope;
		let before = root || Array.from(content.children).find((child) => child.id !== PANEL_ID) || null;
		let parent = root?.parentElement || content;
		// Like Warbuddy, stay outside native flex/grid/card layout rather than adding another card.
		while (parent && scope.contains(parent)) {
			const display = window.getComputedStyle(parent).display;
			if (["block", "flow-root"].includes(display) && !parent.closest("[hidden], aside, nav")) {
				return { parent, before };
			}
			before = parent;
			parent = parent.parentElement;
		}
		return null; // Wait for Torn's page content; never fall back to a body overlay.
	};

	const removePanel = () => {
		liveCprView = undefined;
		document.getElementById(PANEL_ID)?.remove();
		clearRecommendationJoinCues();
		clearRecommendationHighlights();
		clearNativeRoleStates();
		clearCrimeSorting();
		lastRenderedMarkup = "";
		state.pendingHighlight = null;
		state.targetFeedback = null;
		state.highlightObserver?.disconnect();
		state.highlightObserver = null;
		state.highlightRetryQueued = false;
		if (state.autoRefreshTimer) {
			window.clearTimeout(state.autoRefreshTimer);
			state.autoRefreshTimer = undefined;
		}
	};

	const formatTimestamp = (secondsOrIso) => {
		if (!secondsOrIso) return "";
		const date =
			typeof secondsOrIso === "number"
				? new Date(secondsOrIso * 1000)
				: new Date(secondsOrIso);
		if (Number.isNaN(date.getTime())) return "";
		return date.toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
		});
	};

	const toUnixSeconds = (secondsOrIso) => {
		if (!secondsOrIso) return 0;
		if (typeof secondsOrIso === "number") return secondsOrIso;
		const parsed = new Date(secondsOrIso).getTime();
		return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
	};

	const formatRelative = (seconds) => {
		if (!seconds) return "now";
		const diff = seconds - Math.floor(Date.now() / 1000);
		if (diff <= 0) return "now";
		const minutes = Math.round(diff / 60);
		if (minutes < 60) return `${minutes}m`;
		const hours = Math.floor(minutes / 60);
		const remainingMinutes = minutes % 60;
		if (hours < 48) return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
		const days = Math.floor(hours / 24);
		const remainingHours = hours % 24;
		return remainingHours ? `${days}d ${remainingHours}h` : `${days}d`;
	};

	const formatAge = (secondsOrIso) => {
		const seconds = toUnixSeconds(secondsOrIso);
		if (!seconds) return "";
		const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
		const minutes = Math.floor(diff / 60);
		if (minutes < 1) return "just now";
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.floor(minutes / 60);
		const remainingMinutes = minutes % 60;
		if (hours < 48) return remainingMinutes ? `${hours}h ${remainingMinutes}m ago` : `${hours}h ago`;
		const days = Math.floor(hours / 24);
		return `${days}d ago`;
	};

	const formatChance = (chance) => {
		const numeric = Number(chance);
		if (!Number.isFinite(numeric)) return "";
		return `${(numeric * 100).toFixed(1)}%`;
	};

	const getFriendlyErrorMessage = (error) => {
		const message = String(error?.message || "");
		const lower = message.toLowerCase();
		if (lower.includes("torn profile") || lower.includes("torn api") || lower.includes("api rejected")) {
			return `${message} Check profile access.`;
		}
		if (lower.includes("oc planner snapshot") || lower.includes("saved oc planner") || lower.includes("backend")) {
			return `${message} Planner service unavailable.`;
		}
		if (lower.includes("expected json")) {
			return `${message} Invalid backend route.`;
		}
		if (lower.includes("timed out") || lower.includes("network")) {
			return `${message} Check your connection.`;
		}
		return message || "Could not load OC recommendation.";
	};

	const getCrimeUrl = (crimeId) => {
		const id = Number(crimeId || 0);
		if (!id) return "https://www.torn.com/factions.php?step=your&type=1#/tab=crimes";
		return `https://www.torn.com/factions.php?step=your&type=1#/tab=crimes&crimeId=${id}`;
	};

	const normalizeText = (value) =>
		String(value || "")
			.toLowerCase()
			.replace(/\s+/g, " ")
			.trim();
	// Source display names may differ in accents or Unicode composition, not identity.
	// Keep punctuation intact so genuinely different OC names do not collide.
	const normalizeCrimeName = (value) =>
		normalizeText(String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
	const normalizeRoleName = (value) => normalizeText(value).replace(/\s*#?\s*(\d+)$/, " #$1");
	const getCprNumber = (value) => {
		if (value === null || value === undefined || typeof value === "boolean" ||
			(typeof value === "string" && !value.trim()) || !["number", "string"].includes(typeof value)) return undefined;
		const cpr = Number(value);
		return Number.isFinite(cpr) && cpr >= 0 && cpr <= 100 ? cpr : undefined;
	};
	const ROLE_TITLE_SELECTOR =
		"[class*='slotHeader'] [class*='title'], [class*='slotHeader'], [class*='SlotHeader'] [class*='title'], [class*='SlotHeader'], [class*='slot'] [class*='title'], [class*='Slot'] [class*='title']";
	const CRIME_ID_SELECTOR =
		"a[href], button, [data-crime-id], [data-crimeid], [data-oc-id], [data-id]";

	const getRoleTerms = (recommendation) =>
		[
			recommendation?.position,
			recommendation?.role,
		]
			.map(normalizeRoleName)
			.filter(Boolean);

	const getPositionRoleHint = (recommendation) => {
		const position = normalizeRoleName(recommendation?.position);
		const match = position.match(/^(.+?)\s*#\s*(\d+)$/);
		if (!match) return null;
		const role = normalizeRoleName(match[1]);
		const ordinal = Number(match[2]);
		return role && Number.isInteger(ordinal) && ordinal > 0 ? { role, ordinal } : null;
	};

	const NATIVE_ROLE_HEADER = "[class*='slotHeader___'], [class*='SlotHeader___']";
	const NATIVE_CRIME = "[data-oc-id]";
	const NATIVE_ROLE_BODY = "[class*='slotBody___']";
	const NATIVE_JOIN_CONTAINER = "[class*='joinContainer___']";
	const NATIVE_JOIN_BUTTON = "button[class*='joinButton___']";
	const NATIVE_PLANNING_CLOCK = "[class*='planning___']";
	const NATIVE_PLANNING_PROGRESS = "[role='progressbar'], progress, [class*='planningProgress'], [class*='planningCircle'], [class*='progressCircle'], [aria-label*='planning' i]";

	const getRoleCandidateWrapper = (element) =>
		element?.closest(NATIVE_ROLE_HEADER)?.parentElement ||
		element?.closest("[class*='wrapper'], [class*='slot'], [class*='Slot'], li, tr, [role='row']") ||
		element || null;

	const getRoleDisplayTitle = (element) => {
		const title = element?.querySelector?.("[class*='title']") || element;
		if (!title?.querySelector("[class*='successChance___']")) return title?.textContent?.trim() || "";
		const label = title.cloneNode(true);
		label.querySelectorAll("[class*='successChance___']").forEach(chance => chance.remove());
		return label.textContent.trim();
	};
	const getRoleTitleText = (element) => normalizeRoleName(getRoleDisplayTitle(element));

	const findExactRoleTitleElement = (scope, recommendation, strict = false) => {
		const roleTerms = getRoleTerms(recommendation);
		if (!roleTerms.length) return null;
		const root = scope || document;
		const seenWrappers = new Set();
		const nativeHeaders = root.querySelectorAll(NATIVE_ROLE_HEADER);
		const entries = Array.from(nativeHeaders.length ? nativeHeaders : root.querySelectorAll(ROLE_TITLE_SELECTOR))
			.filter((element) => !isInsidePanel(element))
			.map((element) => ({
				text: getRoleTitleText(element),
				wrapper: getRoleCandidateWrapper(element),
			}))
			.filter((entry) => {
				if (!entry.text || !entry.wrapper || seenWrappers.has(entry.wrapper)) return false;
				seenWrappers.add(entry.wrapper);
				return true;
			});

		if (strict) {
			const exact = entries.filter(entry =>
				entry.text === normalizeRoleName(recommendation.position || recommendation.role) &&
				isVisibleElement(entry.wrapper) && getComputedStyle(entry.wrapper).visibility === "visible"
			);
			return exact.length === 1 ? exact[0].wrapper : null;
		}

		const positionHint = getPositionRoleHint(recommendation);
		if (positionHint) {
			const exactPosition = normalizeRoleName(recommendation?.position);
			const exactPositionMatch = entries.find((entry) => entry.text === exactPosition);
			if (exactPositionMatch) return exactPositionMatch.wrapper;
			// Only genuinely unnumbered native titles may use ordinal fallback. A
			// missing #2 must never highlight #1 simply because it appears second.
			const ordinalMatches = entries.filter((entry) => entry.text === positionHint.role);
			return ordinalMatches[positionHint.ordinal - 1]?.wrapper || null;
		}

		const exactMatch = entries.find((entry) => roleTerms.some((term) => entry.text === term));
		if (exactMatch) return exactMatch.wrapper;

		return entries.find((entry) => roleTerms.some((term) => entry.text.startsWith(`${term} `)))?.wrapper || null;
	};

	const getElementCrimeId = (element) => {
		const directId =
			element.getAttribute("data-crime-id") ||
			element.getAttribute("data-crimeid") ||
			element.getAttribute("data-oc-id") ||
			"";
		if (directId) return directId;

		const href = element.getAttribute("href");
		if (href) {
			try {
				const parsed = new URL(href, window.location.origin);
				const hashParams = new URLSearchParams(parsed.hash.replace(/^#\/?/, ""));
				const hrefId =
					parsed.searchParams.get("crimeId") ||
					parsed.searchParams.get("crimeID") ||
					hashParams.get("crimeId") ||
					hashParams.get("crimeID") ||
					"";
				if (hrefId) return hrefId;
			} catch {
				const match = href.match(/[?&#]crimeI?d=(\d+)/i);
				if (match?.[1]) return match[1];
			}
		}

		const dataId = element.getAttribute("data-id") || "";
		const elementContext = normalizeText(`${element.id || ""} ${element.className || ""} ${element.textContent || ""}`);
		return dataId && /\b(oc|crime|organized)\b/.test(elementContext) ? dataId : "";
	};

	const getCurrentPageCrimeId = () => {
		try {
			const parsed = new URL(window.location.href);
			const hashParams = new URLSearchParams(parsed.hash.replace(/^#\/?/, ""));
			return String(
				parsed.searchParams.get("crimeId") ||
					parsed.searchParams.get("crimeID") ||
					hashParams.get("crimeId") ||
					hashParams.get("crimeID") ||
					""
			);
		} catch {
			return "";
		}
	};

	const getCrimeIdsWithin = (element) => {
		if (!element) return new Set();
		const candidates = [element, ...element.querySelectorAll(CRIME_ID_SELECTOR)];
		return new Set(candidates.map(getElementCrimeId).filter(Boolean));
	};

	const getCrimeContainer = (element, crimeId, recommendation) => {
		const id = String(crimeId || "");
		let current = element;
		while (current && current !== document.body && current !== document.documentElement) {
			const crimeIds = getCrimeIdsWithin(current);
			const roleElement = findExactRoleTitleElement(current, recommendation);
			if (
				crimeIds.size === 1 &&
				crimeIds.has(id) &&
				roleElement &&
				(roleElement === current || current.contains(roleElement))
			) {
				return current;
			}
			current = current.parentElement;
		}
		return null;
	};

	const isVisibleElement = (element) =>
		!!element?.isConnected &&
		(typeof element.getClientRects !== "function" || element.getClientRects().length > 0);

	const isInsidePanel = (element) =>
		!!element?.closest?.(`#${PANEL_ID}`);

	const findCrimeElement = (crimeId, recommendation, requireActiveCrime = true) => {
		const id = String(crimeId || "");
		if (!id) return null;
		const activeCrimeId = getCurrentPageCrimeId();
		if (requireActiveCrime && activeCrimeId && activeCrimeId !== id) return null;

		const candidates = Array.from(
			document.querySelectorAll(CRIME_ID_SELECTOR)
		).filter((element) => !isInsidePanel(element) && getElementCrimeId(element) === id);
		const seen = new Set();
		const containers = candidates
			.map((element) => getCrimeContainer(element, id, recommendation))
			.filter((element) => {
				if (!element || seen.has(element)) return false;
				seen.add(element);
				return true;
			});

		return containers.find(isVisibleElement) || containers[0] || null;
	};

	const findRoleElement = (crimeElement, recommendation) => {
		if (!crimeElement || !recommendation) return null;
		const isWithinCrime = (element) =>
			!!element && (element === crimeElement || crimeElement.contains(element));
		const exactTitleMatch = findExactRoleTitleElement(crimeElement, recommendation);
		if (isWithinCrime(exactTitleMatch)) return exactTitleMatch;
		if (getPositionRoleHint(recommendation)) return null;

		const roleTerms = getRoleTerms(recommendation);
		if (!roleTerms.length) return null;

		const candidates = Array.from(
			crimeElement.querySelectorAll(
				"li, tr, [role='row'], [class*='slot'], [class*='Slot'], [class*='role'], [class*='Role'], [class*='member'], [class*='Member'], button, a"
			)
		).filter((element) => !isInsidePanel(element));

		const match = candidates
			.filter((element) => element !== crimeElement)
			.sort((a, b) => normalizeText(a.textContent).length - normalizeText(b.textContent).length)
			.find((element) => {
				const text = normalizeText(element.textContent);
				return text && roleTerms.some((term) => text.includes(term));
			});

		const wrapper =
			match?.closest("li, tr, [role='row'], [class*='slot'], [class*='Slot'], [class*='role'], [class*='Role']") ||
			match ||
			null;
		return isWithinCrime(wrapper) ? wrapper : null;
	};

	const getLowestCommonAncestor = (left, right) => {
		if (!left || !right) return null;
		const leftAncestors = new Set();
		let current = left;
		while (current) {
			leftAncestors.add(current);
			current = current.parentElement;
		}
		current = right;
		while (current && !leftAncestors.has(current)) current = current.parentElement;
		return current || null;
	};

	const getGenericCrimeContainer = (element, crimeId) => {
		const id = String(crimeId || "");
		let current = element;
		for (let depth = 0; current && depth < 9; depth += 1) {
			if (current === document.body || current === document.documentElement) return null;
			const crimeIds = new Set(
				[current, ...current.querySelectorAll(IN_PAGE_CRIME_ID_SELECTOR)]
					.map(getElementCrimeId)
					.filter(Boolean)
			);
			if (
				crimeIds.size === 1 &&
				crimeIds.has(id) &&
				current.querySelector?.(ROLE_TITLE_SELECTOR)
			) {
				return current;
			}
			current = current.parentElement;
		}
		return null;
	};

	const findInPageCrimeBoard = (scope) => {
		const candidates = Array.from(
			scope.querySelectorAll(IN_PAGE_CRIME_ID_SELECTOR)
		).slice(0, 160);
		const containersByCrimeId = new Map();
		for (const candidate of candidates) {
			if (isInsidePanel(candidate)) continue;
			const crimeId = String(getElementCrimeId(candidate) || "");
			if (!crimeId || containersByCrimeId.has(crimeId)) continue;
			const container = getGenericCrimeContainer(candidate, crimeId);
			if (!container || !isVisibleElement(container)) continue;
			containersByCrimeId.set(crimeId, container);
		}

		const containers = [...new Set(containersByCrimeId.values())];
		if (containers.length < 2) return null;
		const board = containers
			.slice(1)
			.reduce((common, container) => getLowestCommonAncestor(common, container), containers[0]);
		if (!board || board === scope || !scope.contains(board) || board === document.body || board === document.documentElement) return null;

		const unsafeTags = new Set([
			"TABLE",
			"TBODY",
			"THEAD",
			"TFOOT",
			"TR",
			"SELECT",
			"OPTION",
			"OPTGROUP",
		]);
		const parent = board.parentElement;
		if (
			!parent ||
			unsafeTags.has(String(board.tagName || "").toUpperCase()) ||
			unsafeTags.has(String(parent.tagName || "").toUpperCase()) ||
			board.querySelectorAll(ROLE_TITLE_SELECTOR).length < 2
		) {
			return null;
		}
		return board;
	};

	const clearRecommendationHighlights = () => {
		document
			.querySelectorAll(".askeladds-oc-planner-highlight")
			.forEach((element) => element.classList.remove("askeladds-oc-planner-highlight"));
		document
			.querySelectorAll(".askeladds-oc-planner-role-highlight")
			.forEach((element) => {
				element.classList.remove("askeladds-oc-planner-role-highlight");
				element.classList.remove("askeladds-oc-planner-role-filled");
			});
	};

	const clearRecommendationJoinCues = () => {
		document
			.querySelectorAll(`.${JOIN_CUE_BADGE_CLASS}`)
			.forEach((element) => element.remove());
	};

	const getRecommendationJoinCue = (recommendations, index) => {
		const recommendation = recommendations[index];
		if (!recommendation) return "";
		const role = recommendation.position || recommendation.role || "assigned role";
		if (getQueueLock(recommendation)) return `${role} · Queue full`;
		const prefix = `Join as ${role}`;
		if (index === 0) {
			if (recommendation.currentCrimeName) {
				return `${prefix} after ${recommendation.currentCrimeName}`;
			}
			if (
				recommendation.availableAt &&
				recommendation.availableAt > Math.floor(Date.now() / 1000)
			) {
				return `${prefix} when free`;
			}
			return `${prefix} now`;
		}

		const previous = recommendations[index - 1];
		return `${prefix} after ${previous?.crimeName || `OC #${previous?.crimeId || "?"}`}`;
	};

	const getRecommendationKey = (recommendation) =>
		`${String(recommendation?.crimeId || "")}|${normalizeText(
			recommendation?.position || recommendation?.role
		)}`;

	const queueRoleKey = (slot) => `${slot?.crimeId}|${normalizeRoleName(slot?.position || slot?.role)}`;

	const normalizePlanningQueueLimitHours = (hours) =>
		Number.isInteger(hours) && hours >= 0 && hours <= MAX_PLANNING_QUEUE_LIMIT_HOURS
			? hours : DEFAULT_PLANNING_QUEUE_LIMIT_HOURS;

	const normalizePlanningQueueWarningHours = (hours) =>
		Number.isInteger(hours) && hours >= 0 && hours <= MAX_PLANNING_QUEUE_LIMIT_HOURS
			? hours : DEFAULT_PLANNING_QUEUE_WARNING_HOURS;

	const queueHoursForTier = (policy, tier) => {
		const rule = policy?.planningQueueByTier?.[tier];
		return {
			limitHours: normalizePlanningQueueLimitHours(rule?.limitHours ?? policy?.planningQueueLimitHours),
			warningHours: normalizePlanningQueueWarningHours(rule?.warningHours ?? policy?.planningQueueWarningHours),
		};
	};

	const eligibleRoleReason = (slot) => {
		const cpr = getCprNumber(slot.cpr);
		return cpr === undefined ? "CPR eligible" : `Eligible · CPR ${cpr}%`;
	};

	const rolePlanningLeft = (slot, now = Math.floor(Date.now() / 1000)) => {
		const doneAt = effectiveJoinedPlanningDoneAt.get(String(slot.crimeId));
		if (!Number.isFinite(doneAt)) return "";
		const minutes = Math.ceil(Math.max(0, doneAt - now) / 60);
		return `Joined planning left: ${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
	};

	const queueLockReason = (lock) =>
		`Queue full · over ${lock.thresholdHours}h of planning ahead`;

	const getRawQueueLock = (slot) => {
		const lock = effectiveQueueLocks.get(queueRoleKey(slot));
		return lock?.unlockAt > Math.floor(Date.now() / 1000) ? lock : null;
	};

	const getQueueLock = (slot) => queueFallbackRoles.has(queueRoleKey(slot)) ? null : getRawQueueLock(slot);

	const isJoinControl = (button) => button.matches(NATIVE_JOIN_BUTTON) ||
		[button.getAttribute("aria-label"), button.textContent].some(label => normalizeText(label) === "join");

	const findRoleJoinTarget = (slot, crime) => {
		if (!isVisibleElement(crime)) return null;

		// The title can live inside a header separate from its Join button. Never
		// climb into a container shared by two roles, or guess a numbered position.
		const role = findExactRoleTitleElement(crime, slot, true);
		const nativeRole = Array.from(role?.children || []).some(child => child.matches(NATIVE_ROLE_HEADER));
		for (let scope = role; scope && scope !== crime; scope = nativeRole ? null : scope.parentElement) {
			const titles = [...scope.querySelectorAll(ROLE_TITLE_SELECTOR)];
			const leaves = titles.filter(title => !title.querySelector(ROLE_TITLE_SELECTOR));
			if (!nativeRole && leaves.length > 1) return null;
			const controls = [...scope.querySelectorAll("button, [role='button']")].filter(button =>
				!isInsidePanel(button) && isVisibleElement(button) && getComputedStyle(button).visibility === "visible" &&
				isJoinControl(button)
			);
			const nativeButtons = controls.filter(button => button.matches(NATIVE_JOIN_BUTTON));
			const joins = nativeButtons.length ? nativeButtons : controls;
			if (!joins.length) continue;
			return joins.length === 1 && !getRoleOccupant(scope, false) ? { role: scope, button: joins[0] } : null;
		}
		return null;
	};

	// Overlay only slots Torn positively identifies. An absent card may simply
	// be filtered or an unopened accordion, so its saved openings still count.
	const mergeLiveCprCards = (payload, cards) => {
		const saved = new Map();
		for (const slot of payload.cprEligibleSlots) saved.set(queueRoleKey(slot), { status: "eligible", slot });
		for (const slot of payload.cprIneligibleSlots) saved.set(queueRoleKey(slot), { status: "outside", slot });
		for (const slot of payload.cprMissingSlots || []) saved.set(queueRoleKey(slot), { status: slot.status, slot });
		const openings = new Map(saved);
		const observed = new Set();
		const candidates = new Map((payload.sortEligibleSlots || []).map(slot => [queueRoleKey(slot), slot]));
		for (const card of cards) {
			for (const role of card.slots) {
				if (role.occupancy === "unknown") continue;
				const input = { crimeId: card.crimeId, crimeName: card.crimeName, difficulty: card.difficulty, position: role.position, cpr: role.cpr };
				const key = queueRoleKey(input);
				observed.add(key);
				candidates.delete(key);
				if (role.occupancy === "occupied") {
					openings.delete(key);
					continue;
				}
				const previous = saved.get(key);
				// An exact decision for this instance already includes its own
				// impact and limits. New or previously unknown slots need a lookup.
				const entry = previous?.status === "eligible" || previous?.status === "outside"
					? previous : getLiveCprSlot(payload, input) || previous;
				if (!entry) continue;
				openings.set(key, entry);
				if (entry.status === "eligible") candidates.set(key, { ...entry.slot, savedOpen: true });
			}
		}
		if (!observed.size) return payload;
		const slots = [...openings.values()];
		const eligible = slots.filter(item => item.status === "eligible").map(item => item.slot);
		const outside = slots.filter(item => item.status === "outside").map(item => item.slot);
		const sortedCandidates = [...candidates.values()];
		return {
			...payload,
			cprEligibleSlots: eligible, cprIneligibleSlots: outside, cprIneligibleCount: outside.length,
			cprMissingCount: slots.filter(item => item.status === "missingCpr").length,
			cprMissingLimitsCount: slots.filter(item => item.status === "missingLimits").length,
			cprOpenSlotCount: slots.length, liveObservedRoleCount: observed.size,
			sortEligibleSlots: sortedCandidates,
			queueFallbackCandidates: payload.allowPlanningQueueFallback ? sortedCandidates : [],
		};
	};

	const syncLiveCprView = () => {
		if (!isForegroundOcView() || !state.active || !isOcCrimesPage()) return;
		const source = state.lastPayload;
		if (!source?.liveCprCatalogue || source.noPlan || source.recommendationMode !== "cpr" || source.cprMemberStatus !== "ready") {
			liveCprView = undefined;
			return;
		}
		const cards = readLiveCprCards();
		if (state.takenRecommendationKeys.size) {
			for (const card of cards) {
				for (const role of card.slots) {
					if (role.occupancy === "open") state.takenRecommendationKeys.delete(
						getRecommendationKey({ crimeId: card.crimeId, position: role.position }));
				}
			}
		}
		const signature = JSON.stringify(cards);
		if (liveCprView?.source === source && liveCprView.signature === signature) return;
		liveCprView = { source, signature, payload: mergeLiveCprCards(source, cards) };
	};

	const getNativeRoleStates = () => {
		const states = new Map();
		const payload = getEffectivePayload();
		if (!payload) return states;
		if (payload.recommendationMode === "cpr") {
			for (const slot of payload.cprEligibleSlots || []) {
				if (!state.takenRecommendationKeys.has(getRecommendationKey(slot))) {
					states.set(queueRoleKey(slot), { slot, tone: CPR_ELIGIBLE_ROLE_CLASS, reason: eligibleRoleReason(slot), noticeClass: "ocp-eligible-reason" });
				}
			}
			for (const slot of payload.queueFallbackCandidates || []) {
				if (!slot.savedOpen) states.set(queueRoleKey(slot), { slot, tone: CPR_ELIGIBLE_ROLE_CLASS, reason: eligibleRoleReason(slot), noticeClass: "ocp-eligible-reason" });
			}
			for (const slot of payload.cprIneligibleSlots || []) {
				states.set(queueRoleKey(slot), { slot, tone: CPR_BLOCKED_ROLE_CLASS, attribute: CPR_LOCK_ATTRIBUTE, reason: slot.reason });
			}
		}
		for (const [key, slot] of effectiveQueueWarnings) {
			const previous = states.get(key);
			if (slot.unlockAt <= Math.floor(Date.now() / 1000) || previous?.attribute === CPR_LOCK_ATTRIBUTE ||
				(payload.recommendationMode === "cpr" && !previous)) continue;
			const cpr = getCprNumber(previous?.slot.cpr);
			const hours = slot.thresholdHours;
			const planning = rolePlanningLeft(slot);
			states.set(key, {
				slot, tone: QUEUE_WARNING_ROLE_CLASS, noticeClass: "ocp-queue-warning-reason",
				reason: planning ? (cpr === undefined ? "Longer planning wait" : `CPR ${cpr}%`)
					: `${cpr === undefined ? "" : `CPR ${cpr}% · `}>${hours}h planning ahead`,
			});
		}
		for (const slot of effectiveQueueLocks.values()) {
			if (getQueueLock(slot)) {
				states.set(queueRoleKey(slot), { slot, tone: QUEUE_FULL_ROLE_CLASS, attribute: QUEUE_LOCK_ATTRIBUTE, reason: queueLockReason(slot) });
			}
		}
		for (const [key, slot] of queueFallbackRoles) {
			states.set(key, { slot, tone: QUEUE_FALLBACK_ROLE_CLASS, reason: "Queue exception · no eligible role within the limit" });
		}
		for (const roleState of states.values()) {
			const planning = rolePlanningLeft(roleState.slot);
			if (planning) roleState.reason += `\n${planning}`;
		}
		return states;
	};

	// Sort visually without moving React-owned nodes or replacing Join controls.
	// Every DOM read here is foreground-only, just like live queue observations.
	const canReadCrimeSorting = () => isForegroundOcView() && state.active && isOcCrimesPage();

	const restoreSortStyle = (element, property, saved) => {
		if (element.style.getPropertyValue(property) !== saved.applied || element.style.getPropertyPriority(property) !== "important") return;
		if (saved.value) element.style.setProperty(property, saved.value, saved.priority);
		else element.style.removeProperty(property);
	};
	const clearCrimeSorting = () => {
		for (const [element, properties] of sortingStyles) {
			for (const [property, saved] of properties) restoreSortStyle(element, property, saved);
		}
		sortingStyles.clear();
	};
	const applySortingStyles = desired => {
		for (const [element, properties] of sortingStyles) {
			for (const [property, saved] of properties) {
				if (!desired.get(element)?.has(property)) {
					restoreSortStyle(element, property, saved);
					properties.delete(property);
				}
			}
			if (!properties.size) sortingStyles.delete(element);
		}
		for (const [element, properties] of desired) {
			const savedProperties = sortingStyles.get(element) || new Map();
			sortingStyles.set(element, savedProperties);
			for (const [property, value] of properties) {
				const previous = savedProperties.get(property);
				const current = element.style.getPropertyValue(property);
				const priority = element.style.getPropertyPriority(property);
				// Preserve native style changes that happened while sorting was active.
				const saved = previous && current === previous.applied && priority === "important"
					? previous : { value: current, priority };
				saved.applied = value;
				savedProperties.set(property, saved);
				if (current !== value || priority !== "important") element.style.setProperty(property, value, "important");
			}
		}
	};

	const sortEligibleCandidates = () => {
		const payload = getEffectivePayload();
		if (!payload || payload.noPlan) return [];
		return [...(payload.sortEligibleSlots || []), ...(payload.recommendationMode === "cpr"
			? [...(payload.cprEligibleSlots || []), ...(payload.queueFallbackCandidates || [])]
			: [...(payload.recommendations || []), ...(payload.flexibleSlots || [])])];
	};
	const sortCprCandidates = payload => {
		if (!payload || payload.noPlan) return [];
		if (payload.recommendationMode === "plan") return payload.sortCprEligibleSlots || payload.flexibleSlots || [];
		return [...(payload.sortEligibleSlots || []), ...(payload.cprEligibleSlots || []), ...(payload.queueFallbackCandidates || [])];
	};
	const crimeHasJoinableRole = (card, id, candidates, roleStates, now) => candidates.some(slot => {
		if (String(slot.crimeId) !== id || getQueueLock(slot) || roleStates.get(queueRoleKey(slot))?.attribute) return false;
		if (Number(slot.availableAt) > now || ((slot.available === "soon" || slot.currentCrimeId) && !slot.availableAt)) return false;
		const button = findRoleJoinTarget(slot, card)?.button;
		if (!button || button.matches(":disabled") || button.closest("[inert]")) return false;
		const ownNotice = joinNotices.get(button);
		const nativeDisabled = ownNotice?.attribute ? ownNotice.previousAriaDisabled : button.getAttribute("aria-disabled");
		return nativeDisabled !== "true";
	});
	const crimeDifficulty = (card, id, candidates, knownName) => {
		const valid = value => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10;
		const saved = state.lastPayload?.crimeSortInfoById?.[id]?.difficulty;
		if (valid(saved)) return saved;
		const candidate = candidates.find(slot => String(slot.crimeId) === id && valid(slot.difficulty));
		if (candidate) return candidate.difficulty;
		// Older personal caches have no sort metadata; use an explicit native tier.
		for (const element of [card, ...card.querySelectorAll("[data-difficulty], [data-tier], [class*='difficulty'], [class*='level___']")]) {
			const value = element.getAttribute("data-difficulty") || element.getAttribute("data-tier");
			const match = value?.match(/^\d{1,2}$/) || element.textContent?.trim().match(/^(?:tier\s+)?(\d{1,2})(?:\s*\/\s*10)?$/i);
			const tier = match ? Number(match[1] || match[0]) : undefined;
			if (valid(tier)) return tier;
		}
		const catalogue = state.lastPayload?.liveCprCatalogue;
		if (catalogue) {
			const name = normalizeCrimeName(knownName ?? readLiveCrimeName(card, catalogue));
			const tier = Object.hasOwn(catalogue, name) && catalogue[name]?.difficulty;
			if (valid(tier)) return tier;
		}
		return undefined;
	};
	const crimeParticipationRank = (card, id) => {
		const headers = [...card.querySelectorAll(NATIVE_ROLE_HEADER)].filter(header =>
			isVisibleElement(header) && (!card.matches(NATIVE_CRIME) || header.closest(NATIVE_CRIME) === card));
		if (!headers.length) {
			const saved = state.lastPayload?.crimeSortInfoById?.[id]?.hasJoinedMembers;
			return saved === true ? 0 : saved === false ? 2 : 1;
		}
		const positions = new Set();
		let complete = true;
		for (const header of headers) {
			const position = getRoleTitleText(header);
			const body = header.parentElement.querySelector(`:scope > ${NATIVE_ROLE_BODY}`);
			if (!position || positions.has(position) || !body || !isVisibleElement(body)) {
				complete = false;
				continue;
			}
			positions.add(position);
			// Occupancy is independent of progress: a fully planned member and
			// a member whose progress is missing still count as already joined.
			const occupant = getRoleOccupant(body, false);
			if (occupant && (occupant.id > 0 || occupant.name)) return 0;
			if (!body.querySelector(NATIVE_JOIN_CONTAINER)) complete = false;
		}
		const expected = state.lastPayload?.queueSlotsByCrime?.[id] || [];
		if (expected.some(slot => !positions.has(normalizeRoleName(slot.position)))) complete = false;
		// An unfamiliar or incomplete lineup must never masquerade as empty.
		return complete ? 2 : 1;
	};
	const compareKnownSortValue = (left, right, descending = false) => {
		if (left === undefined) return right === undefined ? 0 : 1;
		if (right === undefined) return -1;
		return descending ? right - left : left - right;
	};
	const syncCrimeSorting = () => {
		if (!canReadCrimeSorting()) return;
		if (state.sortMode === "native") { clearCrimeSorting(); return; }
		const markers = [...document.querySelectorAll("[data-oc-id], [data-crime-id], [data-crimeid]")]
			.filter(card => !isInsidePanel(card) && /^[1-9]\d*$/.test(getElementCrimeId(card)) && card.querySelector(ROLE_TITLE_SELECTOR));
		const cards = markers.filter(card => !markers.some(other => other !== card && other.contains(card)));
		const groups = new Map();
		for (const card of cards) {
			let item = card, parent = card.parentElement;
			while (parent && parent !== document.body && parent !== document.documentElement &&
				cards.filter(other => parent.contains(other)).length === 1) {
				item = parent; parent = parent.parentElement;
			}
			if (!parent || parent === document.body || parent === document.documentElement) continue;
			const group = groups.get(parent) || [];
			group.push({ card, item, id: getElementCrimeId(card) });
			groups.set(parent, group);
		}
		const desired = new Map();
		const style = (element, property, value) => {
			if (!desired.has(element)) desired.set(element, new Map());
			desired.get(element).set(property, value);
		};
		const candidates = sortEligibleCandidates();
		const joinableFirst = state.sortMode === "joinable";
		const roleStates = joinableFirst ? getNativeRoleStates() : new Map();
		const cprCandidates = joinableFirst ? sortCprCandidates(getEffectivePayload()) : [];
		const now = Math.floor(Date.now() / 1000);
		for (const [parent, group] of groups) {
			if (group.length < 2 || new Set(group.map(entry => entry.item)).size !== group.length) continue;
			const items = new Set(group.map(entry => entry.item));
			const children = [...parent.children];
			const visible = children.filter(child => isVisibleElement(child) && !child.matches("style, script, template"));
			const firstCard = visible.findIndex(child => items.has(child));
			const lastCard = visible.reduce((last, child, index) => items.has(child) ? index : last, -1);
			if (firstCard < 0 || visible.slice(firstCard, lastCard + 1).some(child => !items.has(child))) continue;
			const layout = getComputedStyle(parent);
			const grid = layout.display === "grid" || layout.display === "inline-grid";
			const hasControls = visible.some(child => !items.has(child));
			// Torn can put tabs, filters and Spawn above the cards, with a load-more
			// control below. Support that vertical stack without moving any control
			// into the card run or changing its native DOM position or handlers.
			const vertical = ["block", "flow-root"].includes(layout.display) ||
				(["flex", "inline-flex"].includes(layout.display) && layout.flexDirection === "column") ||
				(grid && /^\d+(?:\.\d+)?px$/.test(layout.gridTemplateColumns.trim()));
			if (hasControls && !vertical) continue;
			if (hasControls) {
				const positioned = visible.some(child => {
					const css = getComputedStyle(child);
					return css.cssFloat !== "none" || ["absolute", "fixed"].includes(css.position);
				});
				// A block container can still contain a row of inline controls.
				// Check visual flow rather than DOM order, which our card ordering
				// intentionally leaves untouched between foreground updates.
				const rectangles = visible.map(child => child.getBoundingClientRect()).sort((a, b) => a.top - b.top || a.left - b.left);
				if (positioned || rectangles.some((rect, index) => index > 0 && rect.top < rectangles[index - 1].bottom - 1)) continue;
			}
			const original = group.map(entry => {
				const doneAt = effectiveJoinedPlanningDoneAt.get(entry.id);
				return { ...entry, index: children.indexOf(entry.item),
					joinable: joinableFirst && crimeHasJoinableRole(entry.card, entry.id, candidates, roleStates, now),
					participation: joinableFirst ? crimeParticipationRank(entry.card, entry.id) : 1,
					remaining: Number.isFinite(doneAt) ? Math.max(0, doneAt - now) : undefined,
					difficulty: crimeDifficulty(entry.card, entry.id, candidates) };
			});
			// If Torn offers no usable Join, show suitable open positions for the next OC.
			// The lookup accepts disabled Join controls and never changes them.
			if (joinableFirst && !original.some(entry => entry.joinable)) {
				for (const entry of original) {
					entry.cprEligible = cprCandidates.some(slot => String(slot.crimeId) === entry.id &&
						findRoleJoinTarget(slot, entry.card));
				}
			}
			const sorted = [...original].sort((a, b) => {
				if (state.sortMode === "tier-asc" || state.sortMode === "tier-desc") {
					return compareKnownSortValue(a.difficulty, b.difficulty, state.sortMode === "tier-desc") || a.index - b.index;
				}
				return Number(b.joinable) - Number(a.joinable) ||
					Number(!!b.cprEligible) - Number(!!a.cprEligible) ||
					a.participation - b.participation ||
					compareKnownSortValue(a.remaining, b.remaining) || a.index - b.index;
			});
			if (sorted.every((entry, index) => entry.item === original[index].item)) continue;
			if (!grid) {
				style(parent, "display", "flex");
				style(parent, "flex-direction", "column");
			}
			const flow = grid ? "grid-order" : "flex-visual";
			if (window.CSS?.supports("reading-flow", flow)) style(parent, "reading-flow", flow);
			const cardPositions = original.map(entry => entry.index).sort((a, b) => a - b);
			children.forEach((child, index) => style(child, "order", String(index)));
			sorted.forEach((entry, index) => style(entry.item, "order", String(cardPositions[index])));
		}
		applySortingStyles(desired);
	};

	const removeJoinNotice = (button, binding) => {
		if (binding.attribute) {
			button.removeAttribute(binding.attribute);
			if (binding.previousAriaDisabled !== "true" && button.getAttribute("aria-disabled") === "true") {
				if (binding.previousAriaDisabled === null) button.removeAttribute("aria-disabled");
				else button.setAttribute("aria-disabled", binding.previousAriaDisabled);
			}
		}
		binding.label.remove();
		joinNotices.delete(button);
	};

	const clearNativeRoleStates = () => {
		window.clearTimeout(queueUnlockTimer);
		queueUnlockTimer = undefined;
		effectiveQueueLocks.clear();
		effectiveQueueWarnings.clear();
		effectiveJoinedPlanningDoneAt.clear();
		queueFallbackRoles.clear();
		for (const [button, binding] of joinNotices) removeJoinNotice(button, binding);
		for (const [role, tone] of paintedRoles) role.classList.remove(tone);
		paintedRoles.clear();
	};

	const syncNativeRoleStates = () => {
		if (!isForegroundOcView() || !state.active || !isOcCrimesPage()) {
			window.clearTimeout(queueUnlockTimer);
			queueUnlockTimer = undefined;
			return;
		}
		refreshEffectiveQueueLocks();
		window.clearTimeout(queueUnlockTimer);
		queueUnlockTimer = undefined;
		const desiredRoles = new Map();
		const desiredNotices = new Map();
		const activeCrimeId = getCurrentPageCrimeId();
		const crimeElements = new Map();
		const now = Math.floor(Date.now() / 1000);
		let nextTimeUpdate = Infinity;
		const nextUnlock = Math.min(Infinity, ...[...effectiveQueueLocks.values(), ...effectiveQueueWarnings.values()]
			.map(slot => slot.unlockAt).filter(unlockAt => unlockAt > now));
		for (const roleState of getNativeRoleStates().values()) {
			const { slot, tone, reason } = roleState;
			const id = String(slot.crimeId);
			if (activeCrimeId && activeCrimeId !== id) continue;
			const crime = crimeElements.get(id) || findCrimeElement(id, slot, false);
			if (!crime) continue;
			crimeElements.set(id, crime);
			const target = findRoleJoinTarget(slot, crime);
			if (!target) continue;
			const doneAt = effectiveJoinedPlanningDoneAt.get(id);
			if (Number.isFinite(doneAt) && doneAt > now) {
				const nextMinute = doneAt - (Math.ceil((doneAt - now) / 60) - 1) * 60;
				nextTimeUpdate = Math.min(nextTimeUpdate, nextMinute);
			}
			desiredRoles.set(target.role, tone);
			if (reason) desiredNotices.set(target.button, { ...roleState, role: target.role });
		}

		for (const [role, tone] of paintedRoles) {
			if (desiredRoles.get(role) !== tone) role.classList.remove(tone);
		}
		paintedRoles.clear();
		for (const [role, tone] of desiredRoles) {
			role.classList.add(tone);
			paintedRoles.set(role, tone);
		}
		for (const [button, binding] of joinNotices) {
			const desired = desiredNotices.get(button);
			if (!desired || desired.attribute !== binding.attribute ||
				binding.label.parentElement !== desired.role) removeJoinNotice(button, binding);
		}
		for (const [button, { attribute, reason, role, noticeClass }] of desiredNotices) {
			const className = noticeClass || (!attribute ? "ocp-queue-fallback-reason"
				: attribute === QUEUE_LOCK_ATTRIBUTE ? "ocp-queue-reason" : "ocp-cpr-reason");
			const existing = joinNotices.get(button);
			if (existing) {
				if (existing.label.textContent !== reason) existing.label.textContent = reason;
				if (existing.label.className !== className) existing.label.className = className;
				continue;
			}
			const label = document.createElement("span");
			label.className = className;
			label.setAttribute(ROLE_NOTICE_ATTRIBUTE, "");
			label.textContent = reason;
			const previousAriaDisabled = button.getAttribute("aria-disabled");
			if (attribute) {
				button.setAttribute("aria-disabled", "true");
				button.setAttribute(attribute, "");
			}
			role.append(label);
			joinNotices.set(button, { attribute, label, previousAriaDisabled });
		}
		const nextUpdate = Math.min(nextUnlock, nextTimeUpdate);
		syncCrimeSorting();
		if (Number.isFinite(nextUpdate)) {
			queueUnlockTimer = window.setTimeout(() => {
				// Threshold changes also affect panel guidance. Ordinary minute
				// ticks only update the existing native role notices.
				if (nextUpdate === nextUnlock && document.visibilityState !== "hidden") render();
				else syncNativeRoleStates();
			}, Math.min(Math.max(1, nextUpdate * 1000 - Date.now() + 1), 2_147_483_647));
		}
	};

	// Keep Torn's native disabled property under its own control. A captured
	// click also covers keyboard activation and role="button" controls.
	window.addEventListener("click", (event) => {
		if (!state.active || !isForegroundOcView() || !isOcCrimesPage()) return;
		const button = event.target?.closest?.("button, [role='button']");
		if (!button || !isJoinControl(button) || isInsidePanel(button)) return;
		refreshEffectiveQueueLocks();
		// Torn can replace a role between observer runs. Check a newly inserted
		// Join against the current role and rules before it has an inline marker.
		const nearbyId = button.closest("[data-crime-id], [data-crimeid], [data-oc-id]");
		const crimeId = nearbyId ? getElementCrimeId(nearbyId) : getCurrentPageCrimeId();
		for (const { slot, attribute } of getNativeRoleStates().values()) {
			if (!attribute || (crimeId && crimeId !== String(slot.crimeId))) continue;
			const crime = findCrimeElement(slot.crimeId, slot);
			if (findRoleJoinTarget(slot, crime)?.button !== button) continue;
			event.preventDefault();
			event.stopImmediatePropagation();
			return;
		}
	}, true);

	const getHighlightRecommendations = (recommendation) =>
		Array.isArray(recommendation?.eligibleRoles)
			? recommendation.eligibleRoles
			: recommendation
				? [recommendation]
				: [];

	const getHighlightRecommendationKey = (recommendation) => {
		const roles = getHighlightRecommendations(recommendation)
			.map((role) => normalizeText(role.position || role.role))
			.filter(Boolean)
			.sort();
		return `${String(recommendation?.crimeId || "")}|${roles.join("+")}`;
	};

	const getHighlightRoleLabel = (recommendation) =>
		String(recommendation?.position || recommendation?.role || "role");

	const groupCprSlotsByCrime = (slots) => {
		const groups = new Map();
		for (const slot of slots) {
			const crimeId = String(slot?.crimeId || "");
			if (!crimeId) continue;
			if (!groups.has(crimeId)) groups.set(crimeId, []);
			groups.get(crimeId).push(slot);
		}
		return Array.from(groups.values());
	};

	const getRecommendationBadgeState = (recommendations, index, crimeElement) => {
		const recommendation = recommendations[index];
		const role = recommendation?.position || recommendation?.role || "assigned role";
		const roleElement = findRoleElement(crimeElement, recommendation);
		const availability = roleElement ? inspectRoleAvailability(roleElement) : null;

		if (availability?.kind === "joined") {
			return {
				kind: "joined",
				label: `Joined as ${role}`,
				status: "You are already in this role",
			};
		}
		if (availability?.kind === "filled") {
			return {
				kind: "filled",
				label: `Role filled: ${role}`,
				status: availability.occupant?.name
					? `Filled by ${availability.occupant.name}`
					: "Filled by another player",
			};
		}
		const lock = getQueueLock(recommendation);
		if (lock) {
			return { kind: "missing", label: `Queue full: ${role}`, status: queueLockReason(lock) };
		}

		const isHighlightedTarget =
			getRecommendationKey(state.lastHighlightRecommendation) ===
			getRecommendationKey(recommendation);
		const feedbackKind = isHighlightedTarget ? state.targetFeedback?.kind : "";
		if (feedbackKind === "opening") {
			return { kind: "opening", label: `Opening: ${role}`, status: "Opening exact OC" };
		}
		if (feedbackKind === "found") {
			return { kind: "found", label: `Role found: ${role}`, status: "Exact OC and role found" };
		}
		if (feedbackKind === "joined") {
			return { kind: "joined", label: `Joined as ${role}`, status: "You are already in this role" };
		}
		if (feedbackKind === "filled") {
			return { kind: "filled", label: `Role filled: ${role}`, status: "Role already filled" };
		}
		if (feedbackKind === "missing") {
			return { kind: "missing", label: `Could not find: ${role}`, status: "Exact OC or role not found" };
		}

		return {
			kind: "planned",
			label: getRecommendationJoinCue(recommendations, index),
			status: "Planned assignment",
		};
	};

	const getRecommendationTooltip = (recommendations, index, badgeState) => {
		const recommendation = recommendations[index];
		if (!recommendation) return "";
		const phase = index === 0 ? "Next" : "Then";
		const crimeName = recommendation.crimeName || "Organized crime";
		const crimeId = recommendation.crimeId || "?";
		const role = recommendation.position || recommendation.role || "assigned role";
		const lines = [
			`${phase} assignment`,
			`Target: ${crimeName} (OC #${crimeId})`,
			`Role: ${role}`,
		];

		if (index === 0 && recommendation.currentCrimeName) {
			const currentId = recommendation.currentCrimeId
				? ` (OC #${recommendation.currentCrimeId})`
				: "";
			lines.push(`After: ${recommendation.currentCrimeName}${currentId}`);
		} else if (index > 0) {
			const previous = recommendations[index - 1];
			lines.push(
				`After: ${previous?.crimeName || "previous assignment"}${
					previous?.crimeId ? ` (OC #${previous.crimeId})` : ""
				}`
			);
		} else if (
			recommendation.availableAt &&
			recommendation.availableAt > Math.floor(Date.now() / 1000)
		) {
			lines.push(`Available: ${formatTimestamp(recommendation.availableAt)}`);
		} else {
			lines.push("Available: now");
		}

		if (recommendation.plannedJoinAt) {
			lines.push(`Planned join: ${formatTimestamp(recommendation.plannedJoinAt)}`);
		}
		if (recommendation.plannedStartAt) {
			lines.push(`Planned start: ${formatTimestamp(recommendation.plannedStartAt)}`);
		}
		lines.push(`Status: ${badgeState.status}`);
		return lines.join("\n");
	};

	const updateRecommendationJoinCue = (badge, item, recommendations, crimeElement) => {
		const badgeState = getRecommendationBadgeState(
			recommendations,
			item.index,
			crimeElement
		);
		const className = `${JOIN_CUE_BADGE_CLASS} ${badgeState.kind}`;
		const title = getRecommendationTooltip(recommendations, item.index, badgeState);
		if (badge.className !== className) badge.className = className;
		if (badge.textContent !== badgeState.label) badge.textContent = badgeState.label;
		if (badge.title !== title) badge.title = title;
	};

	const findCrimeTitleElement = (crimeElement, crimeName) => {
		const target = normalizeCrimeName(crimeName);
		if (!crimeElement || !target) return null;
		return (
			Array.from(
				crimeElement.querySelectorAll(
					"h1, h2, h3, h4, h5, h6, [class*='title'], [class*='Title'], [class*='name'], [class*='Name'], span"
				)
			)
				.filter(
					(element) =>
						!isInsidePanel(element) &&
						!element.classList.contains(JOIN_CUE_BADGE_CLASS) &&
						normalizeCrimeName(element.textContent) === target
				)
				.sort((a, b) => a.children.length - b.children.length)[0] ||
			null
		);
	};

	const syncRecommendationJoinCues = () => {
		if (!isForegroundOcView()) return;
		const recommendations = state.lastPayload?.recommendations || [];
		if (!state.active || !isOcCrimesPage() || !recommendations.length) {
			clearRecommendationJoinCues();
			return;
		}

		const desired = new Map();
		recommendations.forEach((recommendation, index) => {
			const crimeId = String(recommendation.crimeId || "");
			if (!crimeId || desired.has(crimeId)) return;
			desired.set(crimeId, {
				recommendation,
				index,
			});
		});

		const existingByCrimeId = new Map();
		document.querySelectorAll(`.${JOIN_CUE_BADGE_CLASS}`).forEach((badge) => {
			const crimeId = String(badge.dataset.ocpCrimeId || "");
			const item = desired.get(crimeId);
			if (!item || existingByCrimeId.has(crimeId)) {
				badge.remove();
				return;
			}
			const crimeElement = findCrimeElement(crimeId, item.recommendation, false);
			if (!crimeElement) {
				badge.remove();
				return;
			}
			updateRecommendationJoinCue(badge, item, recommendations, crimeElement);
			existingByCrimeId.set(crimeId, badge);
		});

		for (const [crimeId, item] of desired) {
			if (existingByCrimeId.has(crimeId)) continue;
			const crimeElement = findCrimeElement(crimeId, item.recommendation, false);
			const titleElement = findCrimeTitleElement(
				crimeElement,
				item.recommendation.crimeName
			);
			if (!titleElement) continue;

			const badge = document.createElement("span");
			badge.className = JOIN_CUE_BADGE_CLASS;
			badge.dataset.ocpCrimeId = crimeId;
			updateRecommendationJoinCue(badge, item, recommendations, crimeElement);
			titleElement.appendChild(badge);
		}
	};

	const syncTargetFeedbackElement = () => {
		const element = document.querySelector(`#${PANEL_ID} .ocp-target-feedback`);
		if (!element) return;
		const feedback = state.targetFeedback;
		element.hidden = !feedback;
		element.className = `ocp-target-feedback ${feedback?.kind || ""}`.trim();
		element.textContent = feedback?.label || "";
		element.title = feedback?.detail || feedback?.label || "";
	};

	const syncHighlightControls = () => {
		const panel = document.getElementById(PANEL_ID);
		if (!panel) return;
		const findButton = panel.querySelector(".ocp-highlight-again");
		const stopButton = panel.querySelector(".ocp-highlight-stop");
		if (findButton) {
			const roleCount = getHighlightRecommendations(state.lastHighlightRecommendation).length;
			findButton.hidden = !state.lastHighlightRecommendation || !!state.pendingHighlight;
			findButton.textContent = roleCount > 1 ? "Find roles" : "Find role";
			findButton.title = roleCount > 1
				? "Find all eligible roles in this OC again"
				: "Find the exact assigned role again";
		}
		if (stopButton) stopButton.hidden = !state.pendingHighlight;
	};

	const setTargetFeedback = (kind, label, detail = "") => {
		state.targetFeedback = label ? { kind, label, detail } : null;
		syncTargetFeedbackElement();
		window.setTimeout(syncRecommendationJoinCues, 0);
	};

	const cprDiagnostics = (payload) => payload?.recommendationMode === "cpr" ? {
		memberStatus: payload.cprMemberStatus || null,
		openRoles: Number(payload.cprOpenSlotCount || 0),
		eligibleRoles: Number(payload.cprEligibleSlots?.length || 0),
		outsideLimits: Number(payload.cprIneligibleCount || 0),
		missingCpr: Number(payload.cprMissingCount || 0),
		missingLimits: Number(payload.cprMissingLimitsCount || 0),
		rolesReadOnTorn: payload.liveObservedRoleCount || 0,
		snapshotSource: payload.snapshotSource || null,
		snapshotGeneratedAt: payload.cprSnapshotGeneratedAt || payload.snapshotGeneratedAt || null,
	} : null;

	const buildDiagnostics = () => JSON.stringify({
		scriptVersion: SCRIPT_VERSION,
		latestScriptVersion: state.latestScriptVersion || null,
		playerId: Number(state.lastPayload?.memberId || state.profile?.player_id || 0) || null,
		factionId: getPlannerFactionId(state.profile) || null,
		recommendationMode: state.lastPayload?.recommendationMode || null,
		plannerRunId: state.lastPayload?.plannerRunId || null,
		plannerGeneratedAt: state.lastPayload?.plannerGeneratedAt || null,
		snapshotRevision: state.snapshotRevision || null,
		lastCheckedAt: state.lastCheckedAt
			? new Date(state.lastCheckedAt * 1000).toISOString()
			: null,
		lastAttemptAt: state.lastAttemptAt
			? new Date(state.lastAttemptAt).toISOString()
			: null,
		usingCachedPayload: state.usingCachedPayload,
		panelPlacement: "in-page",
		panelMounted: !!document.getElementById(PANEL_ID)?.isConnected,
		currentPageCrimeId: getCurrentPageCrimeId() || null,
		recommendationCount: Number(state.lastPayload?.recommendations?.length || 0),
		cprEligibility: cprDiagnostics(getEffectivePayload()),
		noPlanReason: state.lastPayload?.noPlanReason || null,
		error: state.error || null,
	}, null, 2);

	const copyText = async (value) => {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(value);
			return;
		}
		const textarea = document.createElement("textarea");
		textarea.value = value;
		textarea.style.position = "fixed";
		textarea.style.opacity = "0";
		document.body.appendChild(textarea);
		textarea.select();
		const copied = document.execCommand("copy");
		textarea.remove();
		if (!copied) throw new Error("Copy failed");
	};

	const copyDiagnostics = async () => {
		try {
			await copyText(buildDiagnostics());
			setTargetFeedback("found", "Diagnostics copied", "No API key was included.");
		} catch {
			setTargetFeedback("error", "Copy failed", "Could not copy diagnostics to the clipboard.");
		}
	};

	const setRecommendationTaken = (recommendation, taken) => {
		const key = getRecommendationKey(recommendation);
		if (!key || key.startsWith("|")) return;
		const hadKey = state.takenRecommendationKeys.has(key);
		if (taken === hadKey) return;
		if (taken) state.takenRecommendationKeys.add(key);
		else state.takenRecommendationKeys.delete(key);
		window.setTimeout(() => render(), 0);
	};

	const getRoleOccupant = (roleElement, expandScope = true, visibleOnly = false) => {
		if (!roleElement) return null;
		const roleScope = (expandScope && roleElement.closest?.("[class*='wrapper'], [class*='Wrapper']")) || roleElement;
		const selector =
			"a[href*='profiles.php'], a[href*='XID='], [class*='userName'], [class*='UserName'], [class*='username'], [class*='memberName'], [class*='MemberName'], [class*='playerName']";
		const element = visibleOnly ? [...roleScope.querySelectorAll(selector)].find(liveCardElementVisible) : roleScope.querySelector(selector);
		if (!element || element.closest?.("[class*='slotHeader']")) return null;
		const href = element.getAttribute?.("href") || element.closest?.("a[href]")?.getAttribute("href") || "";
		const idMatch = href.match(/[?&#](?:XID|userI?d|playerI?d)=(\d+)/i);
		return {
			id: Number(idMatch?.[1] || 0),
			name: String(element.textContent || "").trim(),
		};
	};

	const liveCardElementVisible = element => isVisibleElement(element) &&
		!element.closest("[hidden], [aria-hidden='true']") && getComputedStyle(element).visibility === "visible";

	const crimeNameSelector = "h1,h2,h3,h4,h5,h6,[class*='panelTitle___'],[class*='scenarioName___'],[class*='crimeName___'],[class*='title___']";
	const readLiveCrimeName = (card, catalogue) => {
		const explicit = card.getAttribute("data-crime-name") || card.getAttribute("data-oc-name");
		if (explicit?.trim()) return explicit.trim();
		// Some native headers wrap the name together with chance, tier or timers.
		// Match only a complete name inside a header, never prose, badges or role titles.
		const names = new Set();
		const headings = new Set();
		for (const title of card.querySelectorAll(crimeNameSelector)) {
			if (title.closest(NATIVE_CRIME) !== card || title.closest(`${NATIVE_ROLE_HEADER},${NATIVE_ROLE_BODY},.${JOIN_CUE_BADGE_CLASS}`) || !liveCardElementVisible(title)) continue;
			const nativeNodes = Array.from(title.childNodes).filter(node =>
				node.nodeType === Node.TEXT_NODE || (node.nodeType === Node.ELEMENT_NODE && !node.classList.contains(JOIN_CUE_BADGE_CLASS)));
			const label = nativeNodes.map(node => node.textContent).join("").trim();
			const texts = [label, ...nativeNodes.map(node => node.textContent)];
			for (const text of texts) {
				const name = catalogue?.[normalizeCrimeName(text)]?.name;
				if (name) names.add(name);
			}
			if (label && label.length <= 100 && title.matches("h1,h2,h3,h4,h5,h6,[class*='panelTitle___'],[class*='scenarioName___'],[class*='crimeName___']") &&
				nativeNodes.every(node => node.nodeType === Node.TEXT_NODE || !node.children.length)) headings.add(label);
		}
		if (names.size) return names.size === 1 ? [...names][0] : "";
		return headings.size === 1 ? [...headings][0] : "";
	};

	const readLiveCprCards = () => {
		if (!isForegroundOcView() || !state.active || !isOcCrimesPage()) return [];
		const root = document.querySelector(OC_ROOT_SELECTOR) || document.querySelector(INLINE_SCOPE_SELECTOR);
		if (!root) return [];
		const phaseTabs = root.querySelectorAll("[role='tab'][aria-selected='true'], [aria-current='page']");
		if ([...phaseTabs].some(tab => liveCardElementVisible(tab) &&
			/^(?:planning|completed)$/i.test(tab.textContent.trim()))) return [];
		const selectedId = getCurrentPageCrimeId();
		const cards = new Map();
		for (const card of root.querySelectorAll(NATIVE_CRIME)) {
			const crimeId = card.getAttribute("data-oc-id");
			if (!/^[1-9]\d*$/.test(crimeId) || (selectedId && crimeId !== selectedId) ||
				isInsidePanel(card) || !liveCardElementVisible(card)) continue;
			const status = card.closest("[data-oc-status]")?.getAttribute("data-oc-status") ||
				card.closest("[data-crime-status]")?.getAttribute("data-crime-status") || card.getAttribute("data-status");
			if (status && normalizeText(status) !== "recruiting") continue;
			// Two visible copies can disagree during a Torn rerender. Avoid mixing lineups.
			if (cards.has(crimeId)) {
				cards.set(crimeId, null);
				continue;
			}
			const slots = new Map();
			for (const header of card.querySelectorAll(NATIVE_ROLE_HEADER)) {
				if (header.closest(NATIVE_CRIME) !== card || !liveCardElementVisible(header)) continue;
				const position = getRoleDisplayTitle(header).replace(/\s+/g, " ");
				const key = normalizeRoleName(position);
				if (!key) continue;
				// Ambiguous repeated positions cannot be assigned an ordinal from DOM order.
				if (slots.has(key)) {
					slots.set(key, null);
					continue;
				}
				const body = header.parentElement.querySelector(`:scope > ${NATIVE_ROLE_BODY}`);
				let occupancy = "unknown";
				if (body && liveCardElementVisible(body)) {
					const occupant = getRoleOccupant(body, false, true);
					const joins = [...body.querySelectorAll(`${NATIVE_JOIN_CONTAINER} ${NATIVE_JOIN_BUTTON}`)].filter(liveCardElementVisible);
					const hasJoin = joins.length === 1;
					if ((occupant?.id || occupant?.name) && !joins.length) occupancy = "occupied";
					if (hasJoin && !occupant) occupancy = "open"; // Torn may disable Join while the viewer is already in another OC.
				}
				const chance = header.querySelector("[class*='successChance___']");
				const value = chance && liveCardElementVisible(chance) ? chance.textContent.trim().match(/^(\d+(?:\.\d+)?)\s*%?$/) : null;
				slots.set(key, { position, occupancy, cpr: occupancy === "open" ? getCprNumber(value?.[1]) ?? null : null });
			}
			const lineup = [...slots.values()].filter(Boolean);
			if (!lineup.length) continue;
			if (!status && !lineup.some(slot => slot.occupancy === "open") &&
				!state.lastPayload?.queueSlotsByCrime?.[crimeId] && !state.lastPayload?.crimeSortInfoById?.[crimeId]) continue;
			const crimeName = readLiveCrimeName(card, state.lastPayload?.liveCprCatalogue) ||
				state.lastPayload?.crimeSortInfoById?.[crimeId]?.name || "";
			cards.set(crimeId, { crimeId, crimeName, difficulty: crimeDifficulty(card, crimeId, [], crimeName) ?? null, slots: lineup });
		}
		return [...cards.values()].filter(Boolean);
	};

	const inspectRoleAvailability = (roleElement) => {
		const occupant = getRoleOccupant(roleElement);
		if (occupant) {
			const memberId = Number(state.lastPayload?.memberId || state.profile?.player_id || 0);
			const memberName = normalizeText(state.lastPayload?.memberName || state.profile?.name);
			const isYou =
				(occupant.id && memberId && occupant.id === memberId) ||
				(occupant.name && memberName && normalizeText(occupant.name) === memberName);
			if (!isYou) return { kind: "filled", occupant };
			return { kind: "joined", occupant };
		}

		return { kind: "found", occupant };
	};

	const stopHighlightLock = (clearHighlights = true) => {
		state.pendingHighlight = null;
		state.highlightObserver?.disconnect();
		state.highlightObserver = null;
		state.highlightRetryQueued = false;
		if (clearHighlights) clearRecommendationHighlights();
		syncHighlightControls();
	};

	const highlightRecommendation = (recommendationOrCrimeId) => {
		const recommendation =
			typeof recommendationOrCrimeId === "object" && recommendationOrCrimeId
				? recommendationOrCrimeId
				: { crimeId: recommendationOrCrimeId };
		const id = String(recommendation.crimeId || "");
		const roleTargets = getHighlightRecommendations(recommendation);
		if (!id || !roleTargets.length) return { roleFound: false, allRolesFound: false, matches: [] };
		clearRecommendationHighlights();

		let crimeElement = null;
		for (const roleTarget of roleTargets) {
			crimeElement = findCrimeElement(id, roleTarget);
			if (crimeElement) break;
		}
		if (!crimeElement) {
			return {
				roleFound: false,
				allRolesFound: false,
				matches: [],
				missingRecommendations: roleTargets,
			};
		}

		const matches = [];
		const missingRecommendations = [];
		const matchedRoleElements = new Set();
		for (const roleTarget of roleTargets) {
			const roleElement = findRoleElement(crimeElement, roleTarget);
			if (!roleElement || matchedRoleElements.has(roleElement)) {
				missingRecommendations.push(roleTarget);
				continue;
			}
			matchedRoleElements.add(roleElement);
			const availability = inspectRoleAvailability(roleElement);
			roleElement.classList.add("askeladds-oc-planner-role-highlight");
			if (availability.kind === "filled") {
				roleElement.classList.add("askeladds-oc-planner-role-filled");
			}
			matches.push({ recommendation: roleTarget, roleElement, availability });
		}
		if (matches.length && !state.pendingHighlight?.hasScrolled) {
			matches[0].roleElement.scrollIntoView?.({ behavior: "smooth", block: "center" });
			if (state.pendingHighlight) state.pendingHighlight.hasScrolled = true;
		}
		return {
			roleFound: matches.length > 0,
			allRolesFound: matches.length === roleTargets.length,
			matches,
			missingRecommendations,
			availability: matches[0]?.availability,
		};
	};

	const queueHighlightRecommendation = (recommendation) => {
		if (!recommendation?.crimeId || !getHighlightRecommendations(recommendation).length) return;
		const recommendationKey = getHighlightRecommendationKey(recommendation);
		if (state.pendingHighlight?.recommendationKey === recommendationKey) {
			return;
		}
		state.lastHighlightRecommendation = recommendation;
		state.pendingHighlight = {
			recommendation,
			recommendationKey,
			startedAt: Date.now(),
			hasScrolled: false,
		};
		const roleLabels = getHighlightRecommendations(recommendation).map(getHighlightRoleLabel);
		setTargetFeedback(
			"opening",
			"Opening OC",
			roleLabels.length > 1
				? `${recommendation.crimeName || `OC #${recommendation.crimeId}`}: ${roleLabels.join(", ")}`
				: `${recommendation.crimeName || `OC #${recommendation.crimeId}`} / ${roleLabels[0] || "role"}`
		);
		syncHighlightControls();
		state.highlightObserver?.disconnect();
		if (typeof MutationObserver === "function" && document.body) {
			state.highlightObserver = new MutationObserver(() => {
				if (!state.pendingHighlight || state.highlightRetryQueued) return;
				state.highlightRetryQueued = true;
				window.setTimeout(() => {
					state.highlightRetryQueued = false;
					retryPendingHighlight();
				}, 150);
			});
			state.highlightObserver.observe(document.body, { childList: true, subtree: true });
		}
		[0, 100, 250, 500, 900, 1400, 2200, 3200, 4800, 7000, 10000, 14000, 19000, 24000].forEach((delay) => {
			window.setTimeout(() => retryPendingHighlight(), delay);
		});
	};

	const retryPendingHighlight = () => {
		if (!isForegroundOcView()) return;
		const pending = state.pendingHighlight;
		if (!pending) return;
		const result = highlightRecommendation(pending.recommendation);
		const roleTargets = getHighlightRecommendations(pending.recommendation);
		const groupedTarget = Array.isArray(pending.recommendation?.eligibleRoles);
		if (groupedTarget) {
			for (const match of result.matches || []) {
				setRecommendationTaken(match.recommendation, match.availability?.kind === "filled");
			}
			if (result.roleFound) {
				const openCount = result.matches.filter((match) => match.availability?.kind === "found").length;
				const joinedCount = result.matches.filter((match) => match.availability?.kind === "joined").length;
				const filledCount = result.matches.filter((match) => match.availability?.kind === "filled").length;
				const missingCount = Math.max(0, roleTargets.length - result.matches.length);
				const statusParts = [
					openCount ? `${openCount} open` : "",
					joinedCount ? `${joinedCount} joined` : "",
					filledCount ? `${filledCount} filled` : "",
					missingCount ? `${missingCount} still loading` : "",
				].filter(Boolean);
				setTargetFeedback(
					result.allRolesFound && !joinedCount && !filledCount ? "found" : missingCount ? "opening" : openCount ? "found" : filledCount ? "filled" : "joined",
					result.allRolesFound && !joinedCount && !filledCount
						? `${roleTargets.length} eligible role${roleTargets.length === 1 ? "" : "s"} found`
						: statusParts.join(" | "),
					`${pending.recommendation.crimeName || `OC #${pending.recommendation.crimeId}`}: ${result.matches.map((match) => `${getHighlightRoleLabel(match.recommendation)} (${match.availability?.kind || "found"})`).join(", ")}`
				);
			}
			if (result.allRolesFound && Date.now() - pending.startedAt > 2800) {
				stopHighlightLock(false);
				return;
			}
			if (Date.now() - pending.startedAt > 25000) {
				const missingRoles = (result.missingRecommendations || []).map(getHighlightRoleLabel);
				setTargetFeedback(
					"missing",
					result.matches.length
						? `Found ${result.matches.length} of ${roleTargets.length} eligible roles`
						: "Could not find eligible roles",
					missingRoles.length
						? `Missing: ${missingRoles.join(", ")}. The OC may have changed or still be loading.`
						: "OC not found. It may have changed or still be loading."
				);
				stopHighlightLock(false);
			}
			return;
		}
		if (result.roleFound) {
			const availabilityKind = result.availability?.kind || "found";
			const filled = availabilityKind === "filled";
			const joined = availabilityKind === "joined";
			setRecommendationTaken(pending.recommendation, filled);
			setTargetFeedback(
				filled ? "filled" : joined ? "joined" : "found",
				filled ? "Role already filled" : joined ? "Already joined" : "Role found",
				filled && result.availability?.occupant?.name
					? `Occupied by ${result.availability.occupant.name}.`
					: joined
						? `${pending.recommendation.crimeName || `OC #${pending.recommendation.crimeId}`} / ${pending.recommendation.position || pending.recommendation.role || "role"}`
					: `${pending.recommendation.crimeName || `OC #${pending.recommendation.crimeId}`} / ${pending.recommendation.position || pending.recommendation.role || "role"}`
			);
		}
		if (result.roleFound && Date.now() - pending.startedAt > 2800) {
			stopHighlightLock(false);
			return;
		}
		if (Date.now() - pending.startedAt > 25000) {
			setTargetFeedback(
				"missing",
				"Could not find exact OC/role",
				`${pending.recommendation.crimeName || `OC #${pending.recommendation.crimeId}`} / ${pending.recommendation.position || pending.recommendation.role || "role"} not found.`
			);
			stopHighlightLock(false);
		}
	};

	const getMemberId = (member) =>
		Number(
			member?.memberId ||
				member?.userId ||
				member?.playerId ||
				member?.player_id ||
				member?.id ||
				0
		);

	const getMemberName = (member) => {
		if (!member) return "";
		if (typeof member === "string") return member;
		const id = getMemberId(member);
		return (
			member.memberName ||
			member.userName ||
			member.playerName ||
			member.player_name ||
			member.name ||
			member.username ||
			(id ? `Player ${id}` : "")
		);
	};

	const getSlotMember = (slot) => {
		const currentMember =
			slot.currentMember ||
			slot.currentUser ||
			slot.member ||
			slot.user ||
			slot.participant;
		const forcedMember =
			slot.forcedMember ||
			slot.forcedUser ||
			slot.manualMember ||
			slot.manualUser ||
			slot.lockedMember ||
			slot.lockedUser ||
			slot.pinnedMember ||
			slot.pinnedUser ||
			slot.overrideMember ||
			slot.overrideUser;
		const plannedMember =
			forcedMember ||
			slot.expectedMember ||
			slot.plannedMember ||
			slot.assignedMember ||
			slot.recommended ||
			slot.soonRecommended;
		const isForced = !!(
			forcedMember ||
			plannedMember?.forced ||
			currentMember?.forced ||
			slot.forced ||
			slot.isForced ||
			slot.manuallyAssigned ||
			slot.manualAssignment
		);
		const hasCurrentMember = !!(
			currentMember ||
			slot.currentMemberName ||
			slot.currentUserName ||
			slot.currentMemberId ||
			slot.currentUserId
		);
		const currentName =
			getMemberName(currentMember) ||
			slot.currentMemberName ||
			slot.currentUserName ||
			(hasCurrentMember ? slot.memberName || slot.playerName || slot.userName || slot.name : "");
		const plannedName =
			getMemberName(plannedMember) ||
			slot.forcedMemberName ||
			slot.forcedUserName ||
			slot.manualMemberName ||
			slot.manualUserName ||
			slot.lockedMemberName ||
			slot.lockedUserName ||
			slot.pinnedMemberName ||
			slot.pinnedUserName ||
			slot.overrideMemberName ||
			slot.overrideUserName ||
			slot.expectedMemberName ||
			slot.plannedMemberName ||
			slot.assignedMemberName;
		const fallbackName = slot.memberName || slot.playerName || slot.userName || slot.name;
		const name = currentName || plannedName || fallbackName;
		const currentId =
			getMemberId(currentMember) ||
			Number(
				slot.currentMemberId ||
					slot.currentUserId ||
					(hasCurrentMember ? slot.memberId || slot.playerId || slot.userId : 0) ||
					0
			);
		const plannedId =
			getMemberId(plannedMember) ||
			Number(
				slot.forcedMemberId ||
					slot.forcedUserId ||
					slot.manualMemberId ||
					slot.manualUserId ||
					slot.lockedMemberId ||
					slot.lockedUserId ||
					slot.pinnedMemberId ||
					slot.pinnedUserId ||
					slot.overrideMemberId ||
					slot.overrideUserId ||
					slot.expectedMemberId ||
					slot.plannedMemberId ||
					slot.assignedMemberId ||
					0
			);
		const id = currentId || plannedId || Number(slot.memberId || slot.playerId || slot.userId || 0);
		const hasAssignment = !!(id || currentName || plannedName || fallbackName);
		return {
			id,
			name: hasAssignment ? name || (id ? `Player ${id}` : "Planned member") : "Open",
			hasAssignment,
			isCurrent: hasCurrentMember,
			isForced,
		};
	};

	const getExpectedTeam = (crime, memberId) =>
		(crime?.slots || []).map((slot, index) => {
			const member = getSlotMember(slot);
			return {
				slot: slot.position || slot.role || slot.roleImpactLabel || `Slot ${index + 1}`,
				memberId: member.id,
				memberName: member.name,
				isYou: Number(member.id) === Number(memberId),
				isOpen: !member.hasAssignment,
				isCurrent: member.isCurrent,
				isForced: member.isForced,
			};
		});

	const findSlotRecommendations = (planner, memberId) => {
		const recommendations = [];
		for (const crime of planner?.crimes || []) {
			for (const slot of crime.slots || []) {
				const recommended =
					Number(slot.recommended?.memberId) === memberId
						? slot.recommended
						: Number(slot.soonRecommended?.memberId) === memberId
							? slot.soonRecommended
							: undefined;

				if (!recommended) continue;
				const crimeId = crime.id || slot.crimeId || recommended.crimeId;

				recommendations.push({
					type: "slot",
					crimeId,
					crimeName: crime.name || slot.crimeName || recommended.cprCrimeName,
					difficulty: crime.difficulty,
					status: crime.status || slot.status,
					position: slot.position,
					role: slot.role || recommended.cprRoleName,
					roleImpactLabel: slot.roleImpactLabel,
					cpr: recommended.cpr,
					available: recommended.available,
					availableAt: recommended.availableAt,
					currentCrimeId: recommended.currentCrimeId,
					currentCrimeName: recommended.currentCrimeName,
					planningState: slot.planningState,
					planningStep: slot.planningStep,
					globalPlanningStep: slot.globalPlanningStep,
					estimatedStartWaitHours: slot.estimatedStartWaitHours,
					plannedJoinAt: slot.plannedJoinAt,
					plannedStartAt: slot.plannedStartAt,
					plannedMemberEndAt: slot.plannedMemberEndAt,
					plannedOcCompleteAt: slot.plannedOcCompleteAt,
					successChance: crime.recommendedSuccessChance,
					successBand: crime.successBand,
					expectedTeam: getExpectedTeam(crime, memberId),
					warnings: crime.warnings || [],
				});
			}
		}
		return recommendations.sort(
			(a, b) =>
				(a.globalPlanningStep || 9999) - (b.globalPlanningStep || 9999) ||
				(a.planningStep || 9999) - (b.planningStep || 9999) ||
				(a.plannedStartAt || 0) - (b.plannedStartAt || 0)
		);
	};

	const findPlanningSteps = (planner, memberId) =>
		(planner?.planningSteps || [])
			.filter((step) => Number(step.memberId) === memberId)
			.sort(
				(a, b) =>
					(a.globalStep || 9999) - (b.globalStep || 9999) ||
					(a.step || 9999) - (b.step || 9999)
			);

	const findUnassigned = (planner, memberId) =>
		(planner?.unassignedMembers || []).filter(
			(member) => Number(member.memberId) === memberId
		);

	const getSlotCprBand = (slot, crime, cprRequirements = {}) => {
		const fallbackMin = getCprNumber(slot?.minimumRecommendedCpr);
		const fallbackMax = getCprNumber(slot?.maximumRecommendedCpr);
		const impact = ["high", "medium", "low", "useless", "unknown"].includes(slot?.roleImpactLabel)
			? slot.roleImpactLabel
			: "unknown";
		const numericDifficulty = Number(crime?.difficulty);
		const difficulty = Number.isInteger(numericDifficulty) && numericDifficulty >= 1 && numericDifficulty <= 10
			? String(numericDifficulty)
			: "";
		const configured = difficulty ? (cprRequirements?.[impact]?.[difficulty]
			?? (impact === "useless" ? cprRequirements?.low?.[difficulty] : undefined)) : null;
		const min = getCprNumber(configured?.min);
		const max = getCprNumber(configured?.max);
		if (min !== undefined && max !== undefined && min <= max) return { min, max };
		return fallbackMin !== undefined && fallbackMax !== undefined && fallbackMin <= fallbackMax
			? { min: fallbackMin, max: fallbackMax } : undefined;
	};

	const cprBandLabel = (band) => {
		if (!band) return "CPR limits unavailable";
		const { min, max } = band;
		if (min === max) return `${min}% CPR`;
		return max < 100 ? `${Math.round(min)}-${Math.round(max)}% CPR` : `${Math.round(min)}%+ CPR`;
	};
	const formatCprBand = (slot, crime, cprRequirements) =>
		cprBandLabel(getSlotCprBand(slot, crime, cprRequirements));

	const getMemberCprForSlot = (planner, memberId, crime, slot, invalidValue = undefined) => {
		const member = (planner?.members || []).find(
			(item) =>
				Number(item?.memberId || item?.playerId || item?.player_id || item?.id || 0) ===
				Number(memberId)
		);
		const crimes = member?.crimes || {};
		const crimeName = crime?.name || slot?.crimeName || slot?.recommended?.cprCrimeName || "";
		// An exact stored source entry wins. A partial entry may fall through only
		// when its role is absent, never when that role has explicit invalid/zero CPR.
		const crimeEntries = Object.entries(crimes)
			.filter(([name]) => normalizeCrimeName(name) === normalizeCrimeName(crimeName))
			.sort(([left], [right]) => {
				const priority = (name) => name === crimeName ? 0 : normalizeText(name.normalize("NFC")) === normalizeText(crimeName.normalize("NFC")) ? 1 : 2;
				return priority(left) - priority(right);
			});
		const rawPosition = String(slot?.position || "");
		const meaningful = (value) => {
			const base = normalizeRoleName(value).replace(/\s*#\d+$/, "");
			return base !== "" && base !== "unknown" && /\p{L}/u.test(base);
		};
		// A real numbered position defines this slot. Stale metadata for a different
		// role must never substitute its CPR; use mapped role only without a position.
		const position = meaningful(rawPosition) ? rawPosition : String(slot?.role || "");
		if (!meaningful(position)) return undefined;
		const rawBaseRole = position.replace(/\s*#?\s*\d+\s*$/, "").trim();
		const baseRole = normalizeRoleName(position).replace(/\s*#\d+$/, "");
		for (const [, crimeRoles] of crimeEntries) {
			if (!crimeRoles || typeof crimeRoles !== "object") continue;
			const entries = Object.entries(crimeRoles);
			const exact = entries.find(([name]) => name === position)
				|| entries.find(([name]) => normalizeText(name) === normalizeText(position))
				|| entries.find(([name]) => normalizeRoleName(name) === normalizeRoleName(position));
			if (exact) return getCprNumber(exact[1]) ?? invalidValue;
		}
		// Search every spelling of the same OC for the specific position before
		// permitting legacy generic CPR. A generic entry cannot hide an exact #2.
		for (const [, crimeRoles] of crimeEntries) {
			if (!crimeRoles || typeof crimeRoles !== "object") continue;
			const entries = Object.entries(crimeRoles).filter(([name]) => !/#\d+$/.test(normalizeRoleName(name)));
			const generic = entries.find(([name]) => name === rawBaseRole)
				|| entries.find(([name]) => normalizeText(name) === normalizeText(rawBaseRole))
				|| entries.find(([name]) => normalizeRoleName(name) === baseRole);
			if (generic) return getCprNumber(generic[1]) ?? invalidValue;
		}
		return undefined;
	};

	const memberFitsSlotBand = (cpr, slot, crime, cprRequirements) => {
		const band = getSlotCprBand(slot, crime, cprRequirements);
		return getCprNumber(cpr) !== undefined && !!band && cpr >= band.min && cpr <= band.max;
	};

	const findFlexibleSlots = (planner, memberId, cprRequirements) => {
		const flexibleSlots = [];
		for (const crime of planner?.crimes || []) {
			for (const slot of crime.slots || []) {
				if (!slot?.recommended?.anyFree || slot.currentUserId || slot.currentUserName) continue;
				const cpr = getMemberCprForSlot(planner, memberId, crime, slot);
				if (!memberFitsSlotBand(cpr, slot, crime, cprRequirements)) continue;
				flexibleSlots.push({
					crimeId: crime.id || slot.crimeId,
					crimeName: crime.name || slot.crimeName || slot.recommended.cprCrimeName,
					difficulty: crime.difficulty,
					position: slot.position,
					role: slot.role || slot.recommended.cprRoleName,
					roleImpactLabel: slot.roleImpactLabel,
					cpr,
					cprBand: formatCprBand(slot, crime, cprRequirements),
					successChance: crime.recommendedSuccessChance,
				});
			}
		}

		return flexibleSlots.sort(
			(a, b) =>
				(a.difficulty || 0) - (b.difficulty || 0) ||
				String(a.crimeName || "").localeCompare(String(b.crimeName || "")) ||
				String(a.position || "").localeCompare(String(b.position || ""))
		);
	};

	const evaluateCprSlot = (crime, slot, cpr, band) => {
		const details = {
			crimeId: crime.id || slot.crimeId,
			crimeName: crime.name || slot.crimeName,
			difficulty: crime.difficulty,
			position: slot.position,
			role: slot.role,
			roleImpactLabel: slot.roleImpactLabel,
			successChance: crime.recommendedSuccessChance,
			cpr,
		};
		if (cpr === undefined) return { status: "missingCpr", slot: details };
		const min = getCprNumber(band?.min);
		const max = getCprNumber(band?.max);
		if (min === undefined || max === undefined || min > max) return { status: "missingLimits", slot: details };
		if (cpr < min || cpr > max) {
			const limit = min === max ? `requires ${min}%` : cpr < min ? `needs ${min}%+` : `max ${max}%`;
			return { status: "outside", slot: { ...details, reason: `CPR ${cpr}% · ${limit}` } };
		}
		details.cprBand = cprBandLabel(band);
		return { status: "eligible", slot: details };
	};

	// Store only this member's CPR and the effective limits for each numbered
	// position. Newly spawned instances share these rules, never their occupancy.
	const buildLiveCprCatalogue = (planner, memberId, requirements) => {
		const catalogue = Object.create(null);
		const member = (planner.members || []).find(item =>
			Number(item?.memberId || item?.playerId || item?.player_id || item?.id) === memberId);
		const personalPlanner = { members: member ? [member] : [] };
		for (const crime of [...(planner.catalogue || []), ...(planner.crimes || [])]) {
			const key = normalizeCrimeName(crime?.name);
			if (!key || catalogue[key] === null) continue;
			const tier = Number(crime.difficulty) || undefined;
			const entry = catalogue[key] ??= { name: crime.name, difficulty: tier, roles: Object.create(null) };
			if (tier && entry.difficulty && entry.difficulty !== tier) {
				catalogue[key] = null; // A name alone cannot identify these contradictory rules.
				continue;
			}
			entry.difficulty ??= tier;
			for (const slot of crime.slots || []) {
				const position = slot.position || slot.role;
				const roleKey = normalizeRoleName(position);
				if (!roleKey || roleKey === "unknown") continue;
				const previous = entry.roles[roleKey];
				if (previous?.band) continue;
				const band = getSlotCprBand(slot, crime, requirements);
				if (previous && !band) continue;
				entry.roles[roleKey] = {
					position, role: slot.role || position, roleImpactLabel: slot.roleImpactLabel,
					band,
					// Null means the source explicitly recorded an invalid CPR. Only
					// an absent observation may fall back to the native role's CPR.
					cpr: getMemberCprForSlot(personalPlanner, memberId, crime, slot, null),
				};
			}
		}
		return catalogue;
	};

	const getLiveCprSlot = (payload, observed) => {
		const catalogue = payload.liveCprCatalogue || {};
		const key = normalizeCrimeName(observed.crimeName);
		const entry = Object.hasOwn(catalogue, key) ? catalogue[key] : null;
		const roleKey = normalizeRoleName(observed.position);
		const tier = Number(observed.difficulty) || undefined;
		const sameTier = !tier || !entry?.difficulty || tier === entry.difficulty;
		const saved = sameTier && entry?.roles && Object.hasOwn(entry.roles, roleKey) ? entry.roles[roleKey] : null;
		const crime = { id: observed.crimeId, name: observed.crimeName, difficulty: tier || entry?.difficulty };
		const role = saved || { position: observed.position, role: observed.position };
		const cpr = saved?.cpr === undefined ? getCprNumber(observed.cpr) : getCprNumber(saved.cpr);
		if (!saved) return { status: "missingLimits", slot: { crimeId: crime.id, crimeName: crime.name, difficulty: crime.difficulty, position: role.position, role: role.role, cpr } };
		return evaluateCprSlot(crime, role, cpr, saved.band);
	};

	const findCprEligibility = (planner, memberId, cprRequirements) => {
		const eligibleSlots = [];
		const ineligibleSlots = [];
		const missingSlots = [];
		let missingCprCount = 0;
		let missingLimitsCount = 0;
		let openSlotCount = 0;

		for (const crime of planner?.crimes || []) {
			const crimeStatus = String(crime.status || "").trim().toLowerCase();
			if (crimeStatus && crimeStatus !== "recruiting") continue;
			if (crime.openSlots !== undefined && Number(crime.openSlots) <= 0) continue;
			for (const slot of crime.slots || []) {
				if (slot.currentUserId || slot.currentUserName) continue;
				openSlotCount += 1;
				const cpr = getMemberCprForSlot(planner, memberId, crime, slot);
				const band = getSlotCprBand(slot, crime, cprRequirements);
				const result = evaluateCprSlot(crime, slot, cpr, band);
				if (result.status === "eligible") eligibleSlots.push(result.slot);
				else if (result.status === "outside") ineligibleSlots.push(result.slot);
				else {
					missingSlots.push({ ...result.slot, status: result.status });
					if (result.status === "missingCpr") missingCprCount += 1;
					else missingLimitsCount += 1;
				}
			}
		}

		eligibleSlots.sort(
			(a, b) =>
				(a.difficulty || 0) - (b.difficulty || 0) ||
				String(a.crimeName || "").localeCompare(String(b.crimeName || "")) ||
				String(a.position || "").localeCompare(String(b.position || ""))
		);
		return { eligibleSlots, ineligibleSlots, missingSlots, missingCprCount, missingLimitsCount, openSlotCount };
	};

	const getProfileMemberIdentity = (profile) => {
		const memberId = Number(profile?.player_id || profile?.profile?.player_id || 0);
		const memberName =
			profile?.name ||
			profile?.player_name ||
			profile?.profile?.name ||
			profile?.profile?.player_name ||
			(memberId ? `Player ${memberId}` : "");
		return { memberId, memberName };
	};

	const getRecommendationPolicyStatus = (recommendationPolicy = {}) => ({
		planningQueueByTier: recommendationPolicy.planningQueueByTier || {},
		planningQueueLimitHours: normalizePlanningQueueLimitHours(recommendationPolicy.planningQueueLimitHours),
		planningQueueWarningHours: normalizePlanningQueueWarningHours(recommendationPolicy.planningQueueWarningHours),
		allowPlanningQueueFallback: recommendationPolicy.allowPlanningQueueFallback === true,
		runtimeStatus: String(recommendationPolicy.runtimeStatus || ""),
		runtimeMessage: String(recommendationPolicy.runtimeMessage || ""),
		runtimeError: String(recommendationPolicy.runtimeError || ""),
		snapshotSource: String(recommendationPolicy.snapshotSource || ""),
		snapshotGeneratedAt: recommendationPolicy.snapshotGeneratedAt || null,
		cprSnapshotStatus: String(recommendationPolicy.cprSnapshotStatus || ""),
		cprSnapshotGeneratedAt: recommendationPolicy.cprSnapshotGeneratedAt || null,
		cprSnapshotError: String(recommendationPolicy.cprSnapshotError || ""),
	});

	// Keep this queue calculation aligned with the website's ocPlanningQueue.
	const joinedPlanningSeconds = (progress) => {
		const incomplete = progress.filter(percent => percent < 100);
		if (!incomplete.length) return 0;
		return (incomplete.length - Math.max(...incomplete) / 100) * PLANNING_TURN_SECONDS;
	};

	const getJoinedPlanningDoneAt = (crime, snapshotUnix, fractionalProgress) => {
		if (!snapshotUnix) return crime.currentPlanningDoneAt;
		const progress = (crime.slots || []).flatMap(slot => {
			const raw = slot?.currentProgress;
			if (!slot?.currentUserId || typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return [];
			const percent = fractionalProgress && raw <= 1 ? raw * 100 : raw;
			return percent <= 100 ? [percent] : [];
		});
		if (!progress.length) return crime.currentPlanningDoneAt;
		const remaining = joinedPlanningSeconds(progress);
		return remaining ? Math.floor(snapshotUnix + remaining) : undefined;
	};

	const getQueueUnlockAt = (crime, target, now, joinedDoneAt, includeScheduledTurns, limitHours) => {
		const counted = [];
		let countedUntil = Math.max(now, joinedDoneAt || now);
		if (countedUntil > now) counted.push({ start: now, end: countedUntil });
		if (includeScheduledTurns) {
			const targetStart = (target.recommended && target.plannedStartAt) || Infinity;
			const joinedIds = new Set(crime.slots.map(slot => slot.currentUserId).filter(Boolean));
			const scheduled = crime.slots.flatMap(slot => {
				const start = slot.plannedStartAt;
				const member = slot.recommended;
				if (slot.position === target.position || slot.currentUserId || !member?.memberId || member.anyFree ||
					joinedIds.has(member.memberId) || !start || !Number.isFinite(start) || start >= targetStart) return [];
				return [{ start, end: slot.plannedMemberEndAt || start + PLANNING_TURN_SECONDS }];
			}).sort((a, b) => a.start - b.start);

			for (const turn of scheduled) {
				const start = Math.max(countedUntil, turn.start);
				const end = Math.min(targetStart, turn.end);
				if (end <= start) continue;
				counted.push({ start, end });
				countedUntil = end;
			}
		}
		let excess = counted.reduce((total, turn) => total + turn.end - turn.start, 0) - limitHours * 3600;
		if (excess <= 0) return 0;
		for (const turn of counted) {
			const duration = turn.end - turn.start;
			if (excess <= duration) return Math.ceil(turn.start + excess);
			excess -= duration;
		}
		return 0;
	};

	const readVisiblePlanningProgress = (header, body) => {
		const style = header.querySelector(NATIVE_PLANNING_CLOCK)?.getAttribute("style") || "";
		const angle = style.match(/--oc-clock-planning-bg\)\s*(\d+(?:\.\d+)?)deg/i);
		if (angle && Number(angle[1]) <= 360) return Number(angle[1]) / 360 * 100;

		for (const element of body.querySelectorAll(NATIVE_PLANNING_PROGRESS)) {
			if (element.matches("progress[value]")) return getCprNumber(element.position * 100);
			const value = element.getAttribute("aria-valuenow");
			if (value?.trim()) {
				const min = Number(element.getAttribute("aria-valuemin") ?? 0);
				const max = Number(element.getAttribute("aria-valuemax") ?? 100);
				const percent = getCprNumber((Number(value) - min) / (max - min) * 100);
				if (max > min && percent !== undefined) return percent;
			}
			const explicit = getCprNumber(element.getAttribute("data-progress"));
			if (explicit !== undefined) return explicit;
			const percent = element.getAttribute("aria-label")?.match(/(\d+(?:\.\d+)?)\s*%/) ||
				element.textContent?.trim().match(/^(\d+(?:\.\d+)?)\s*%$/);
			const parsed = getCprNumber(percent?.[1]);
			if (parsed !== undefined) return parsed;
		}
		return undefined;
	};

	const readVisibleQueue = (card, savedSlots, includeScheduledTurns, now) => {
		const savedByPosition = new Map(savedSlots.map(slot => [normalizeRoleName(slot.position), slot]));
		const hasScheduledTurns = includeScheduledTurns && savedSlots.some(slot => slot.recommended);
		const visibleSlots = new Map();
		for (const header of card.querySelectorAll(NATIVE_ROLE_HEADER)) {
			if (header.closest(NATIVE_CRIME) !== card || !isVisibleElement(header)) continue;
			const position = getRoleTitleText(header);
			const body = header.parentElement.querySelector(`:scope > ${NATIVE_ROLE_BODY}`);
			if (!position || !body || visibleSlots.has(position)) return null;
			const open = !!body.querySelector(NATIVE_JOIN_CONTAINER);
			const occupant = open ? null : getRoleOccupant(body, false);
			const progress = open ? undefined : readVisiblePlanningProgress(header, body);
			if (!open && (progress === undefined || (hasScheduledTurns && !occupant?.id))) return null;
			visibleSlots.set(position, {
				position, open, progress, occupant,
				currentUserId: occupant?.id,
			});
		}
		if (!visibleSlots.size || [...savedByPosition.keys()].some(position => !visibleSlots.has(position))) return null;

		const lineup = [...visibleSlots.values()];
		const signature = JSON.stringify(lineup.map(slot => [slot.position, slot.open, slot.currentUserId || slot.occupant?.name, slot.progress]));
		let observed = visibleQueueObservations.get(card);
		if (observed?.signature !== signature) {
			const progress = lineup.filter(slot => !slot.open).map(slot => slot.progress);
			observed = { signature, joinedDoneAt: Math.floor(now + joinedPlanningSeconds(progress)) };
			visibleQueueObservations.set(card, observed);
		}

		const joinedIds = new Set(lineup.map(slot => slot.currentUserId).filter(Boolean));
		const slots = lineup.map(slot => {
			const saved = savedByPosition.get(slot.position);
			const scheduled = slot.open && saved?.recommended && !joinedIds.has(saved.recommended.memberId);
			return scheduled ? { ...saved, ...slot } : slot;
		});
		return { slots, joinedDoneAt: observed.joinedDoneAt };
	};

	const getQueueFallbackRoles = (payload, visibleCrimes, now) => {
		const exceptions = new Map();
		if (!payload.allowPlanningQueueFallback || !effectiveQueueLocks.size) return exceptions;

		for (const slot of payload.queueFallbackCandidates || []) {
			if (slot.availableAt > now) continue;
			const card = visibleCrimes.get(String(slot.crimeId));
			const role = card && findExactRoleTitleElement(card, slot, true);
			if (role) {
				const button = findRoleJoinTarget(slot, card)?.button;
				if (!button || button.matches(":disabled")) continue;
				const ownNotice = joinNotices.get(button);
				const nativeAriaDisabled = ownNotice?.attribute
					? ownNotice.previousAriaDisabled
					: button.getAttribute("aria-disabled");
				if (nativeAriaDisabled === "true") continue;
			} else if (!slot.savedOpen) {
				continue;
			}

			// Any known eligible opening within the cap, including one on
			// another part of the board, prevents the exception.
			if (!getRawQueueLock(slot)) return new Map();
			exceptions.set(queueRoleKey(slot), slot);
		}
		return exceptions;
	};

	const refreshEffectiveQueueLocks = () => {
		syncLiveCprView();
		const payload = getEffectivePayload();
		effectiveQueueLocks = new Map(Object.entries(payload?.queueLocks || {}));
		effectiveQueueWarnings = new Map(Object.entries(payload?.queueWarnings || {}));
		effectiveJoinedPlanningDoneAt = new Map(Object.entries(payload?.joinedPlanningDoneAtByCrime || {})
			.filter(([, doneAt]) => Number.isFinite(doneAt) && doneAt >= 0));
		queueFallbackRoles = new Map();
		if (!payload || document.visibilityState !== "visible" || (!isTornPda && !document.hasFocus())) return;

		const activeId = getCurrentPageCrimeId();
		const now = Math.floor(Date.now() / 1000);
		const includeScheduledTurns = payload.recommendationMode === "plan";
		const visibleCrimes = new Map();
		const hasTierRules = Object.keys(payload.planningQueueByTier || {}).length > 0;
		const cards = [...document.querySelectorAll(NATIVE_CRIME)];
		if (payload.allowPlanningQueueFallback) cards.push(...document.querySelectorAll("[data-crime-id], [data-crimeid]"));
		for (const card of cards) {
			const crimeId = getElementCrimeId(card);
			if (!/^\d+$/.test(crimeId) || (activeId && activeId !== crimeId) || visibleCrimes.has(crimeId) || !isVisibleElement(card)) continue;
			visibleCrimes.set(crimeId, card);
			if (!card.matches(NATIVE_CRIME)) continue;
			const queue = readVisibleQueue(card, payload.queueSlotsByCrime?.[crimeId] || [], includeScheduledTurns, now);
			if (!queue) continue;
			const tier = hasTierRules ? crimeDifficulty(card, crimeId, []) : undefined;
			const { limitHours, warningHours } = queueHoursForTier(payload, tier);
			effectiveJoinedPlanningDoneAt.set(crimeId, queue.joinedDoneAt);
			for (const [hours, states] of [[limitHours, effectiveQueueLocks], [warningHours, effectiveQueueWarnings]]) {
				for (const key of states.keys()) {
					if (key.startsWith(`${crimeId}|`)) states.delete(key);
				}
				if (!hours) continue;
				for (const slot of queue.slots) {
					if (!slot.open) continue;
					const unlockAt = getQueueUnlockAt(queue, slot, now, queue.joinedDoneAt, states === effectiveQueueLocks && includeScheduledTurns, hours);
					if (unlockAt) {
						const target = { crimeId, position: slot.position, unlockAt, thresholdHours: hours };
						states.set(queueRoleKey(target), target);
					}
				}
			}
		}
		queueFallbackRoles = getQueueFallbackRoles(payload, visibleCrimes, now);
	};

	const buildQueueLocks = (planner, mode, policy, threshold) => {
		const includeScheduledTurns = threshold === "limitHours" && mode === "plan";
		const now = Math.floor(Date.now() / 1000);
		const snapshotUnix = Math.floor(Date.parse(planner.generatedAt) / 1000);
		const fractionalProgress = planner.snapshotKind ? planner.snapshotKind === "cpr" : mode === "cpr";
		const locks = {};
		for (const crime of planner.crimes || []) {
			if (normalizeText(crime.status) !== "recruiting" || !/^\d+$/.test(String(crime.id || ""))) continue;
			const hours = queueHoursForTier(policy, crime.difficulty)[threshold];
			if (!hours) continue;
			const joinedDoneAt = getJoinedPlanningDoneAt(crime, snapshotUnix, fractionalProgress);
			for (const slot of crime.slots || []) {
				if (slot.currentUserId || slot.currentUserName) continue;
				const position = slot.position || slot.role;
				if (!position) continue;
				const unlockAt = getQueueUnlockAt(crime, slot, now, joinedDoneAt, includeScheduledTurns, hours);
				if (unlockAt) {
					const target = { crimeId: crime.id, position, unlockAt, thresholdHours: hours };
					locks[queueRoleKey(target)] = target;
				}
			}
		}
		return locks;
	};

	const getQueueSlotsByCrime = (planner, mode) => Object.fromEntries((planner.crimes || [])
		.filter(crime => normalizeText(crime.status) === "recruiting" && /^\d+$/.test(String(crime.id || "")))
		.map(crime => [String(crime.id), (crime.slots || []).flatMap(slot => {
			const position = slot.position || slot.role;
			if (!position) return [];
			if (mode !== "plan" || slot.currentUserId || slot.currentUserName || !slot.recommended?.memberId) return [{ position }];
			return [{
				position,
				recommended: { memberId: slot.recommended.memberId, anyFree: slot.recommended.anyFree },
				plannedStartAt: slot.plannedStartAt,
				plannedMemberEndAt: slot.plannedMemberEndAt,
			}];
		})]));

	const buildJoinedPlanningDoneAtByCrime = (planner, mode) => {
		const result = {};
		const snapshotUnix = Math.floor(Date.parse(planner.generatedAt) / 1000);
		const fractionalProgress = planner.snapshotKind ? planner.snapshotKind === "cpr" : mode === "cpr";
		for (const crime of planner.crimes || []) {
			if (normalizeText(crime.status) !== "recruiting" || !/^\d+$/.test(String(crime.id || ""))) continue;
			const slots = crime.slots || [];
			const joined = slots.filter(slot => slot.currentUserId || slot.currentUserName);
			const progress = joined.map(slot => {
				const raw = slot.currentProgress;
				if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
				const percent = fractionalProgress && raw <= 1 ? raw * 100 : raw;
				return percent >= 0 && percent <= 100 ? percent : undefined;
			});
			if (slots.length && !joined.length) result[String(crime.id)] = 0;
			else if (joined.length && progress.every(percent => percent !== undefined)) {
				const remaining = joinedPlanningSeconds(progress);
				if (!remaining) result[String(crime.id)] = 0;
				else if (Number.isFinite(snapshotUnix) && snapshotUnix > 0) result[String(crime.id)] = Math.floor(snapshotUnix + remaining);
			}
			if (result[String(crime.id)] === undefined && Number.isFinite(crime.currentPlanningDoneAt) && crime.currentPlanningDoneAt > 0) {
				result[String(crime.id)] = crime.currentPlanningDoneAt;
			}
		}
		return result;
	};

	const findQueueFallbackCandidates = (planner, memberId, mode, cprRequirements, forCprSort = false) => {
		const candidates = [];
		for (const crime of planner.crimes || []) {
			if (normalizeText(crime.status) !== "recruiting" || !/^\d+$/.test(String(crime.id || ""))) continue;
			for (const slot of crime.slots || []) {
				const position = slot.position || slot.role;
				if (!position) continue;
				const assigned = slot.recommended;
				const personalAssignment = mode === "plan" && !assigned?.anyFree;
				if (personalAssignment && Number(assigned?.memberId) !== memberId) continue;
				const availableAt = personalAssignment ? assigned.availableAt : undefined;
				if (personalAssignment && !forCprSort && (assigned.available === "soon" || assigned.currentCrimeId) && !availableAt) continue;
				if (!personalAssignment || forCprSort) {
					const cpr = getMemberCprForSlot(planner, memberId, crime, slot);
					if (!memberFitsSlotBand(cpr, slot, crime, cprRequirements)) continue;
				}
				candidates.push({
					crimeId: crime.id, position, availableAt,
					savedOpen: !slot.currentUserId && !slot.currentUserName,
				});
			}
		}
		return candidates;
	};

	const buildMemberPayload = (profile, planner, recommendationPolicy = {}) => {
		const { memberId, memberName } = getProfileMemberIdentity(profile);
		const recommendationMode = recommendationPolicy.mode === "cpr" ? "cpr" : "plan";
		const policyStatus = getRecommendationPolicyStatus(recommendationPolicy);
		const cprRequirements = recommendationPolicy.cprRequirements || {};
		const recommendations = recommendationMode === "plan"
			? findSlotRecommendations(planner, memberId)
			: [];
		const planningSteps = recommendationMode === "plan" ? findPlanningSteps(planner, memberId) : [];
		const unassigned = recommendationMode === "plan" ? findUnassigned(planner, memberId) : [];
		const flexibleSlots = recommendationMode === "plan"
			? findFlexibleSlots(planner, memberId, cprRequirements)
			: [];
		const cprEligibility = recommendationMode === "cpr"
			? findCprEligibility(planner, memberId, cprRequirements)
			: { eligibleSlots: [], ineligibleSlots: [], missingCprCount: 0, missingLimitsCount: 0, openSlotCount: 0 };
		const missingCpr = (planner?.missingCprMembers || []).some(
			(member) => Number(member.memberId) === memberId
		);
		const hasCprProfile = (planner?.members || []).some(
			(member) =>
				Number(member?.memberId || member?.playerId || member?.player_id || member?.id || 0) ===
				memberId
		);
		const sortEligibleSlots = findQueueFallbackCandidates(planner, memberId, recommendationMode, cprRequirements);
		const hasQueueLimit = policyStatus.planningQueueLimitHours > 0 ||
			Object.values(policyStatus.planningQueueByTier).some(rule => rule?.limitHours > 0);
		const cprMemberStatus = recommendationMode !== "cpr"
			? ""
			: hasCprProfile
				? "ready"
				: missingCpr
					? "missing_cpr"
					: "not_full_member";

		return {
			memberId,
			memberName,
			factionId: getPlannerFactionId(profile),
			noPlan: false,
			recommendationMode,
			...policyStatus,
			plannerRunId: planner?.id,
			plannerGeneratedAt: planner?.generatedAt,
			summary: planner?.summary,
			queueLocks: buildQueueLocks(planner, recommendationMode, policyStatus, "limitHours"),
			queueWarnings: buildQueueLocks(planner, recommendationMode, policyStatus, "warningHours"),
			queueSlotsByCrime: getQueueSlotsByCrime(planner, recommendationMode),
			joinedPlanningDoneAtByCrime: buildJoinedPlanningDoneAtByCrime(planner, recommendationMode),
			crimeSortInfoById: Object.fromEntries((planner.crimes || []).map(crime => [String(crime.id), {
				name: crime.name,
				difficulty: crime.difficulty,
				hasJoinedMembers: Array.isArray(crime.slots) && crime.slots.length
					? crime.slots.some(slot => !!(slot.currentUserId || slot.currentUserName)) : undefined,
			}])),
			sortEligibleSlots,
			sortCprEligibleSlots: recommendationMode === "plan"
				? findQueueFallbackCandidates(planner, memberId, recommendationMode, cprRequirements, true) : undefined,
			queueFallbackCandidates: policyStatus.allowPlanningQueueFallback && hasQueueLimit
				? sortEligibleSlots : [],
			recommendations,
			hasAssignedRole: recommendations.length > 0,
			planningSteps,
			unassigned,
			flexibleSlots,
			cprEligibleSlots: cprEligibility.eligibleSlots,
			cprIneligibleSlots: cprEligibility.ineligibleSlots,
			cprMissingSlots: cprEligibility.missingSlots || [],
			liveCprCatalogue: recommendationMode === "cpr" && hasCprProfile
				? buildLiveCprCatalogue(planner, memberId, cprRequirements) : undefined,
			cprIneligibleCount: cprEligibility.ineligibleSlots.length,
			cprMissingCount: cprEligibility.missingCprCount,
			cprMissingLimitsCount: cprEligibility.missingLimitsCount,
			cprOpenSlotCount: cprEligibility.openSlotCount,
			cprMemberStatus,
			missingCpr,
			warnings: planner?.warnings || [],
		};
	};

	const buildNoPlanPayload = (profile, noPlanReason, recommendationPolicy = {}) => ({
		...getProfileMemberIdentity(profile),
		factionId: getPlannerFactionId(profile),
		noPlan: true,
		noPlanReason: noPlanReason || "missing",
		recommendationMode: recommendationPolicy.mode === "cpr" ? "cpr" : "plan",
		...getRecommendationPolicyStatus(recommendationPolicy),
		plannerRunId: null,
		plannerGeneratedAt: null,
		summary: null,
		recommendations: [],
		hasAssignedRole: false,
		planningSteps: [],
		unassigned: [],
		flexibleSlots: [],
		cprEligibleSlots: [],
		cprIneligibleCount: 0,
		cprMissingCount: 0,
		cprMissingLimitsCount: 0,
		cprOpenSlotCount: 0,
		cprMemberStatus: "",
		missingCpr: false,
		warnings: [],
	});

	const syncInteractiveState = () => {
		const panel = document.getElementById(PANEL_ID);
		if (!panel) return;
		state.collapsed = panel.classList.contains("collapsed");
		state.disclosureOpen = !!panel.querySelector(".ocp-disclosure")?.open;
		state.flexibleOpen = !!panel.querySelector(".ocp-flexible")?.open;
	};

	const setCollapsed = (collapsed) => {
		state.collapsed = !!collapsed;
		storage.set(COLLAPSED_STORAGE_KEY, state.collapsed ? "1" : "0");
		document.getElementById(PANEL_ID)?.classList.toggle("collapsed", state.collapsed);
		render();
	};

	const addTapHandler = (element, handler) => {
		if (!element) return;
		let lastTouchAt = 0;
		element.addEventListener("touchend", (event) => {
			lastTouchAt = Date.now();
			event.preventDefault();
			handler(event);
		});
		element.addEventListener("click", (event) => {
			if (Date.now() - lastTouchAt < 500) return;
			handler(event);
		});
	};

	const refreshRecommendations = async (force) => {
		if (state.loading || !state.active || !isOcCrimesPage()) return;

		const keyInput = document.querySelector(`#${PANEL_ID} .ocp-api-key`);
		const key = String(keyInput?.value || getStoredKey()).trim();
		if (!key) {
			state.error = "Enter your Torn API key first.";
			render();
			return;
		}

		const requestVersion = ++state.requestVersion;
		const isCurrentRequest = () => requestVersion === state.requestVersion && getStoredKey() === key;
		saveStoredKey(key);
		state.lastAttemptAt = Date.now();
		state.loading = true;
		state.error = "";
		state.progress = "Loading your Torn profile...";
		render();

		try {
			const previousFactionId = getPlannerFactionId(state.profile);
			const previousMemberId = Number(state.profile?.player_id || 0);
			let profile = force ? null : getCachedProfile(key);
			let fetchedProfile = false;
			if (!profile) {
				state.progress = "Validating API key with Torn...";
				render();
				profile = await getProfileWithKey(key);
				fetchedProfile = true;
			}
			if (!isCurrentRequest()) return;
			if (fetchedProfile) saveCachedProfile(key, profile);
			if (!state.active || !isOcCrimesPage()) {
				state.lastAttemptAt = 0;
				state.progress = "";
				return;
			}
			const currentFactionId = getPlannerFactionId(profile);
			if (!currentFactionId) {
				throw new Error("Your Torn profile does not currently show a faction.");
			}
			state.profile = profile;
			if ((previousFactionId && previousFactionId !== currentFactionId) ||
				(previousMemberId && previousMemberId !== Number(profile.player_id))) {
				stopHighlightLock();
				clearRecommendationJoinCues();
				clearRecommendationHighlights();
				clearCachedMemberPayload();
				state.lastPlanner = null;
				state.lastPayload = null;
				state.snapshotRevision = "";
				state.lastHighlightRecommendation = null;
				state.targetFeedback = null;
				state.takenRecommendationKeys.clear();
			}
			if (!state.lastPayload) hydrateCachedMemberPayload(key, profile);

			state.progress = "Loading latest OC planner snapshot...";
			render();

			const snapshot = await getLatestPlanner(
				currentFactionId,
				state.lastPayload ? state.snapshotRevision : "",
				force
			);
			if (!isCurrentRequest()) return;
			const checkedAt = Math.floor(Date.now() / 1000);
			if (!state.active || !isOcCrimesPage()) {
				state.lastAttemptAt = 0;
				state.progress = "";
				return;
			}
			state.snapshotRevision = snapshot.revision;
			state.latestScriptVersion = String(snapshot.scriptRelease?.latestVersion || "");
			state.scriptInstallUrl = String(snapshot.scriptRelease?.installUrl || "");
			if (snapshot.unchanged && state.lastPayload) {
				state.lastCheckedAt = checkedAt;
				state.usingCachedPayload = false;
				state.progress = "";
				state.error = "";
				saveCachedMemberPayload(
					key,
					state.profile,
					state.lastPayload,
					checkedAt,
					state.snapshotRevision
				);
				if (snapshot.status !== "unavailable") {
					void recordScriptAccessIfNeeded(state.profile, {
						id: state.lastPayload.plannerRunId,
						generatedAt: state.lastPayload.plannerGeneratedAt,
					});
				}
				return;
			}
			const planner = snapshot.recommendationPolicy.plannerRefreshRequired
				? null
				: snapshot.planner;
			state.lastPlanner = planner;
			const nextPayload = planner
				? buildMemberPayload(state.profile, planner, snapshot.recommendationPolicy)
				: buildNoPlanPayload(state.profile, snapshot.status, snapshot.recommendationPolicy);
			const nextRecommendationKeys = new Set(
				nextPayload.recommendations.map(getRecommendationKey)
			);
			if (planner) {
				state.takenRecommendationKeys = new Set(
					[...state.takenRecommendationKeys].filter((key) => nextRecommendationKeys.has(key))
				);
			} else {
				stopHighlightLock();
				clearRecommendationJoinCues();
				state.lastHighlightRecommendation = null;
				state.targetFeedback = null;
				state.takenRecommendationKeys.clear();
			}
			state.lastPayload = nextPayload;
			state.lastCheckedAt = checkedAt;
			state.usingCachedPayload = false;
			if (!state.takenRecommendationKeys.size && state.targetFeedback?.kind === "filled") {
				state.targetFeedback = null;
			}
			saveCachedMemberPayload(
				key,
				state.profile,
				state.lastPayload,
				checkedAt,
				state.snapshotRevision
			);
			state.progress = "";
			state.error = "";
			clearRecommendationHighlights();
			if (snapshot.status !== "unavailable") {
				void recordScriptAccessIfNeeded(state.profile, planner);
			}
		} catch (error) {
			if (!isCurrentRequest()) return;
			state.error = getFriendlyErrorMessage(error);
			state.progress = "";
		} finally {
			if (isCurrentRequest()) {
				state.loading = false;
				render();
				scheduleAutoRefresh();
			}
		}
	};

	const getNextRefreshDelay = () => {
		if (state.error) return ACTIVE_REFRESH_MS;
		const payload = state.lastPayload;
		if (
			payload?.noPlanReason === "refreshing" ||
			payload?.runtimeStatus === "plan_generating" ||
			payload?.cprSnapshotStatus === "refreshing"
		) {
			return ACTIVE_REFRESH_MS;
		}
		return AUTO_REFRESH_MS;
	};

	const scheduleAutoRefresh = (delay = getNextRefreshDelay()) => {
		if (state.autoRefreshTimer) window.clearTimeout(state.autoRefreshTimer);
		state.autoRefreshTimer = undefined;
		if (!state.active || !isOcCrimesPage() || !getStoredKey()) return;
		state.autoRefreshTimer = window.setTimeout(() => {
			if (document.visibilityState === "hidden") {
				scheduleAutoRefresh(delay);
				return;
			}
			if (state.active && isOcCrimesPage() && getStoredKey()) {
				refreshRecommendations(false);
			}
		}, delay);
	};
	const isRefreshDue = () => {
		const lastActivityAt = Math.max(state.lastAttemptAt, state.lastCheckedAt * 1000);
		return !lastActivityAt || Date.now() - lastActivityAt >= getNextRefreshDelay();
	};
	const getRefreshRemainingDelay = () => {
		const lastActivityAt = Math.max(state.lastAttemptAt, state.lastCheckedAt * 1000);
		if (!lastActivityAt) return 0;
		return Math.max(1000, getNextRefreshDelay() - (Date.now() - lastActivityAt));
	};

	const resumeVisibleRefresh = () => {
		if (!isForegroundOcView()) return;
		syncPageActivation();
		retryPendingHighlight();
		if (
			state.active &&
			isOcCrimesPage() &&
			getStoredKey() &&
			!state.loading &&
			isRefreshDue()
		) {
			refreshRecommendations(false);
		}
	};

	const statItem = (label, value) =>
		value
			? `<span class="ocp-stat"><span class="ocp-stat-label">${escapeHtml(label)}</span><span class="ocp-stat-value">${escapeHtml(value)}</span></span>`
			: "";

	const statRow = (...items) => {
		const markup = items.filter(Boolean).join("");
		return markup ? `<div class="ocp-stat-row">${markup}</div>` : "";
	};

	const compactCrimeLabel = (name, id) => {
		const crimeName = name || "Organized crime";
		return id ? `${crimeName} #${id}` : crimeName;
	};

	const currentOcLabel = (recommendation) => {
		if (recommendation.currentCrimeName) {
			const current = compactCrimeLabel(
				recommendation.currentCrimeName,
				recommendation.currentCrimeId
			);
			return recommendation.availableAt
				? `${current} - free ${formatTimestamp(recommendation.availableAt)}`
				: current;
		}
		if (recommendation.availableAt && recommendation.availableAt > Math.floor(Date.now() / 1000)) {
			return `Free ${formatTimestamp(recommendation.availableAt)}`;
		}
		return "Free now";
	};

	const currentStepTitle = (recommendation) => {
		if (recommendation?.currentCrimeName) return "Finish current OC";
		if (recommendation?.availableAt && recommendation.availableAt > Math.floor(Date.now() / 1000)) {
			return "Wait until free";
		}
		if (getQueueLock(recommendation)) return "Wait for the planning queue";
		return "Ready now";
	};

	const currentStepCard = (recommendation) => {
		if (!recommendation) return "";
		return `
			<div class="ocp-plan-box current ocp-compact-line" title="${escapeHtml(currentOcLabel(recommendation))}">
				<span class="ocp-line-label">Current</span>
				<span class="ocp-line-value">${escapeHtml(currentStepTitle(recommendation))} - ${escapeHtml(currentOcLabel(recommendation))}</span>
			</div>
		`;
	};

	const recommendationCard = (recommendation, index) => {
		const crimeUrl = getCrimeUrl(recommendation.crimeId);
		const timelineLabel = index === 0 ? "Next" : "Then";
		const action = getQueueLock(recommendation) ? "Queue full ·" : "Join";
		const startLabel =
			recommendation.plannedStartAt && recommendation.plannedStartAt > Math.floor(Date.now() / 1000)
				? `${formatRelative(recommendation.plannedStartAt)} (${formatTimestamp(recommendation.plannedStartAt)})`
				: "now";
		const plannedFinishAt = recommendation.plannedOcCompleteAt || recommendation.plannedMemberEndAt;
		const finishLabel = plannedFinishAt
			? `${formatRelative(plannedFinishAt)} (${formatTimestamp(plannedFinishAt)})`
			: "";
		const successChance = formatChance(recommendation.successChance);
		const team = recommendation.expectedTeam || [];
		const getTeamState = (member) =>
			member.isCurrent ? "Joined" : member.isForced ? "Forced" : member.isOpen ? "Open" : "Planned";
		const lineupCounts = team.reduce(
			(counts, member) => {
				counts[getTeamState(member).toLowerCase()] += 1;
				return counts;
			},
			{ joined: 0, planned: 0, forced: 0, open: 0 }
		);
		const lineupSummary = [
			lineupCounts.joined ? `${lineupCounts.joined} joined` : "",
			lineupCounts.planned ? `${lineupCounts.planned} planned` : "",
			lineupCounts.forced ? `${lineupCounts.forced} forced` : "",
			lineupCounts.open ? `${lineupCounts.open} open` : "",
		]
			.filter(Boolean)
			.join(" <span aria-hidden=\"true\">&middot;</span> ");
		const expectedTeam = team
			.map(
				(member) => {
					const teamState = getTeamState(member);
					const stateClass = teamState.toLowerCase();
					return `
					<span class="ocp-team-chip ${member.isYou ? "you" : ""} ${member.isCurrent ? "current" : ""} ${member.isForced ? "forced" : ""} ${member.isOpen ? "open" : ""}">
						<span class="ocp-chip-slot">${escapeHtml(member.slot)}:</span>
						<span class="ocp-chip-member">${escapeHtml(member.memberName)}</span>
						<span class="ocp-chip-flags">
							<span class="ocp-chip-flag ${stateClass}">${teamState}</span>
							${member.isForced && teamState !== "Forced" ? `<span class="ocp-chip-flag forced">Forced</span>` : ""}
						</span>
					</span>
				`;
				}
			)
			.join("");
		const nextMeta = [recommendation.difficulty ? `T${recommendation.difficulty}` : ""]
			.filter(Boolean)
			.join("");
		const miniMeta = [
			`Start ${startLabel}`,
			finishLabel ? `Finish ${finishLabel}` : "",
			getCprNumber(recommendation.cpr) !== undefined ? `${Math.round(Number(recommendation.cpr))}% CPR` : "",
			successChance ? `${successChance} success` : "",
		]
			.filter(Boolean)
			.map((item) => `<span>${escapeHtml(item)}</span>`)
			.join("");

		return `
			<div class="ocp-card plan next">
				<a class="ocp-plan-box next ocp-card-link" href="${escapeHtml(crimeUrl)}" data-ocp-crime-id="${escapeHtml(recommendation.crimeId)}" data-ocp-crime-name="${escapeHtml(recommendation.crimeName || "")}" data-ocp-role="${escapeHtml(recommendation.role || "")}" data-ocp-position="${escapeHtml(recommendation.position || "")}" data-ocp-role-impact="${escapeHtml(recommendation.roleImpactLabel || "")}">
					<span class="ocp-next-head">
						<span class="ocp-next-main"><strong>${timelineLabel}:</strong> ${action} ${escapeHtml(compactCrimeLabel(recommendation.crimeName, recommendation.crimeId))} / ${escapeHtml(recommendation.position || recommendation.role || "Slot")}</span>
						${nextMeta ? `<span class="ocp-next-meta">${escapeHtml(nextMeta)}</span>` : ""}
					</span>
					${miniMeta ? `<span class="ocp-mini-meta">${miniMeta}</span>` : ""}
					${expectedTeam ? `<span class="ocp-team"><span class="ocp-team-title"><span>Lineup</span><span class="ocp-team-summary">${lineupSummary}</span></span><span class="ocp-team-chips">${expectedTeam}</span></span>` : ""}
				</a>
			</div>
		`;
	};

	const flexibleSlotCard = (slot, cprMode = false) => {
		const crimeUrl = getCrimeUrl(slot.crimeId);
		const successChance = formatChance(slot.successChance);
		const linkLabel = cprMode ? "Find eligible role" : `View role in OC #${slot.crimeId}`;
		const meta = [
			slot.difficulty ? `T${slot.difficulty}` : "",
			getCprNumber(slot.cpr) !== undefined ? `${Math.round(Number(slot.cpr))}% CPR` : "",
			slot.cprBand ? `needs ${slot.cprBand}` : "",
			successChance ? `${successChance} success` : "",
		]
			.filter(Boolean)
			.map((item) => `<span>${escapeHtml(item)}</span>`)
			.join("");

		return `
			<div class="ocp-flexible-item">
				<div class="ocp-card-heading">
					<span>${escapeHtml(compactCrimeLabel(slot.crimeName, slot.crimeId))}</span>
					<span class="ocp-muted">${escapeHtml(slot.position || slot.role || "Slot")}</span>
					${getQueueLock(slot) ? '<span class="ocp-pill">Queue full</span>' : cprMode ? `<span class="ocp-pill">CPR eligible</span>` : ""}
				</div>
				${meta ? `<div class="ocp-mini-meta">${meta}</div>` : ""}
				<a class="ocp-card-link" href="${escapeHtml(crimeUrl)}" data-ocp-crime-id="${escapeHtml(slot.crimeId)}" data-ocp-crime-name="${escapeHtml(slot.crimeName || "")}" data-ocp-role="${escapeHtml(slot.role || "")}" data-ocp-position="${escapeHtml(slot.position || "")}" data-ocp-role-impact="${escapeHtml(slot.roleImpactLabel || "")}">${escapeHtml(linkLabel)}</a>
			</div>
		`;
	};

	const cprEligibleCrimeCard = (slots) => {
		const crime = slots[0];
		if (!crime) return "";
		const crimeUrl = getCrimeUrl(crime.crimeId);
		const successChance = formatChance(crime.successChance);
		const roleChips = slots
			.map((slot) => {
				const role = slot.position || slot.role || "Slot";
				const cpr = getCprNumber(slot.cpr) !== undefined ? `${Math.round(Number(slot.cpr))}%` : "CPR ?";
				const requirement = slot.cprBand ? `Needs ${slot.cprBand}` : "Within limits";
				const queue = getQueueLock(slot) ? '<span class="ocp-cpr-role-requirement">Queue full</span>' : "";
				return `<span class="ocp-cpr-role-chip" title="${escapeHtml(`${role}: ${cpr}. ${requirement}`)}"><span>${escapeHtml(role)}</span><strong>${escapeHtml(cpr)}</strong>${slot.cprBand ? `<span class="ocp-cpr-role-requirement">needs ${escapeHtml(slot.cprBand)}</span>` : ""}${queue}</span>`;
			})
			.join("");
		const meta = [
			crime.difficulty ? `T${crime.difficulty}` : "",
			successChance ? `${successChance} success` : "",
		]
			.filter(Boolean)
			.join(" | ");

		return `
			<div class="ocp-flexible-item">
				<a class="ocp-card-link ocp-cpr-crime-link" href="${escapeHtml(crimeUrl)}" data-ocp-target-kind="cpr-crime" data-ocp-crime-id="${escapeHtml(crime.crimeId)}" data-ocp-crime-name="${escapeHtml(crime.crimeName || "")}">
					<span class="ocp-cpr-crime-head">
						<strong class="ocp-cpr-crime-name">${escapeHtml(compactCrimeLabel(crime.crimeName, crime.crimeId))}</strong>
						<span class="ocp-pill">${slots.length} role${slots.length === 1 ? "" : "s"}</span>
					</span>
					<span class="ocp-cpr-role-row" aria-label="Eligible roles">${roleChips}</span>
					<span class="ocp-cpr-link-meta"><span>${escapeHtml(meta)}</span><span>Find role${slots.length === 1 ? "" : "s"}</span></span>
				</a>
			</div>
		`;
	};

	const unassignedCard = (member) => `
		<div class="ocp-card need-more">
			<div class="ocp-card-title">No assignment</div>
			${member.reason ? `<div>${escapeHtml(member.reason)}</div>` : ""}
			<div class="ocp-grid">
				${member.bestCprCrimeName ? `<div class="ocp-label">Best fit</div><div class="ocp-value">${escapeHtml(member.bestCprCrimeName)}</div>` : ""}
				${member.bestCprRoleName ? `<div class="ocp-label">Role</div><div class="ocp-value">${escapeHtml(member.bestCprRoleName)}</div>` : ""}
				${member.bestCpr ? `<div class="ocp-label">CPR</div><div class="ocp-value">${escapeHtml(Math.round(Number(member.bestCpr)))}%</div>` : ""}
				${member.availableAt ? `<div class="ocp-label">Available</div><div class="ocp-value">${escapeHtml(formatRelative(member.availableAt))}</div>` : ""}
			</div>
			${member.reasonCrimeId ? `<a class="ocp-card-link" href="${escapeHtml(getCrimeUrl(member.reasonCrimeId))}">${escapeHtml(compactCrimeLabel(member.reasonCrimeName, member.reasonCrimeId))}${member.reasonPosition ? ` / ${escapeHtml(member.reasonPosition)}` : ""}</a>` : ""}
		</div>
	`;

	const renderCprSnapshotStatus = (payload) => {
		const snapshotAge = formatAge(payload.cprSnapshotGeneratedAt || payload.snapshotGeneratedAt);
		if (payload.snapshotSource === "plan_fallback") {
			return '<div class="ocp-flexible-note ocp-muted">Refreshing CPR; showing saved data.</div>';
		}
		if (payload.cprSnapshotStatus === "failed") {
			return `<div class="ocp-flexible-note ocp-muted">CPR refresh failed.${snapshotAge ? ` Data ${escapeHtml(snapshotAge)}.` : ""}</div>`;
		}
		if (payload.cprSnapshotStatus === "refreshing") {
			return `<div class="ocp-flexible-note ocp-muted">Refreshing CPR.${snapshotAge ? ` Data ${escapeHtml(snapshotAge)}.` : ""}</div>`;
		}
		return "";
	};

	const renderCprEligibilityResults = (payload) => {
		const eligibleSlots = (payload.cprEligibleSlots || []).filter(
			(slot) => !state.takenRecommendationKeys.has(getRecommendationKey(slot))
		);
		const eligibleCrimeGroups = groupCprSlotsByCrime(eligibleSlots);
		const eligibleItems = eligibleCrimeGroups.map(cprEligibleCrimeCard).join("");
		const unavailableCount = Number(payload.cprIneligibleCount || 0);
		const missingCount = Number(payload.cprMissingCount || 0);
		const missingLimitsCount = Number(payload.cprMissingLimitsCount || 0);
		const exclusionSummary = [
			unavailableCount ? `${unavailableCount} outside your CPR limits` : "",
			missingCount ? `${missingCount} missing role CPR` : "",
			missingLimitsCount ? `${missingLimitsCount} missing CPR limits` : "",
		]
			.filter(Boolean)
			.join(" | ");
		const snapshotStatus = renderCprSnapshotStatus(payload);
		const roleCount = eligibleSlots.length;
		const crimeCount = eligibleCrimeGroups.length;
		const openSlotCount = Number(payload.cprOpenSlotCount || 0);
		let rule = "No open eligible roles.";
		if (roleCount) {
			rule = "Green fits your CPR. Yellow means a longer planning wait; Join remains allowed. Red shows a CPR or queue restriction.";
		} else if (payload.cprMemberStatus === "not_full_member") {
			rule = "Recruit status: roles appear after full membership.";
		} else if (payload.cprMemberStatus === "missing_cpr") {
			rule = "No roles: your CPR data is missing.";
		} else if (!openSlotCount) {
			rule = "No open roles right now.";
		} else if (unavailableCount && !missingCount) {
			rule = "No roles within your CPR limits.";
		} else if (missingCount) {
			rule = "No roles: CPR is missing for these roles.";
		} else if (missingLimitsCount) {
			rule = "No roles: CPR limits are missing for these roles.";
		}

		return `
			<div class="ocp-cpr-overview">
				<div class="ocp-cpr-summary">
					<span class="ocp-cpr-mode">CPR</span>
					<span class="ocp-cpr-counts"><strong>${roleCount} open eligible</strong><span>${crimeCount} OC${crimeCount === 1 ? "" : "s"}</span></span>
				</div>
				<div class="ocp-cpr-rule"><span class="ocp-cpr-swatch" aria-hidden="true"></span><span>${escapeHtml(rule)}</span></div>
				${snapshotStatus ? `<div class="ocp-cpr-warning">${snapshotStatus}</div>` : ""}
			</div>
			${eligibleItems ? `<details class="ocp-flexible ocp-cpr-details"${state.flexibleOpen ? " open" : ""}>
				<summary>Open eligible roles (${roleCount})</summary>
				<div class="ocp-flexible-body">
					${exclusionSummary ? `<div class="ocp-flexible-note ocp-muted">${escapeHtml(exclusionSummary)}</div>` : ""}
					${eligibleItems}
				</div>
			</details>` : ""}
		`;
	};

	const getNoPlanCopy = (payload) => {
		if (payload.noPlanReason === "unavailable") {
			return {
				title: "Planner unavailable",
				message: "Disabled for this faction.",
			};
		}
		if (payload.recommendationMode === "cpr" && payload.cprSnapshotStatus === "refreshing") {
			return {
				title: "Loading CPR",
				message: "Waiting for the first snapshot.",
			};
		}
		if (payload.recommendationMode === "cpr" && payload.cprSnapshotStatus === "failed") {
			return {
				title: "CPR unavailable",
				message: "Refresh failed; retrying.",
			};
		}
		if (payload.noPlanReason === "failed" || payload.runtimeStatus === "plan_failed") {
			return {
				title: "Plan failed",
				message: "Admin refresh required.",
			};
		}
		if (payload.noPlanReason === "stale" || payload.runtimeStatus === "plan_stale") {
			return {
				title: "Plan outdated",
				message: "Admin refresh required.",
			};
		}
		if (payload.noPlanReason === "refreshing") {
			return {
				title: "Plan refreshing",
				message: "Assignments hidden until ready.",
			};
		}
		return {
			title: "No faction plan",
			message: payload.recommendationMode === "cpr" ? "CPR snapshot required." : "Admin setup required.",
		};
	};

	const renderResults = () => {
		const payload = getEffectivePayload();
		if (!payload) return "";
		if (payload.noPlan) {
			const copy = getNoPlanCopy(payload);
			return `
				<div class="ocp-card no-plan">
					<div class="ocp-card-title">${copy.title}</div>
					<div>${copy.message}</div>
				</div>
			`;
		}
		if (payload.recommendationMode === "cpr") {
			return renderCprEligibilityResults(payload);
		}

		const cards = payload.recommendations.map(recommendationCard).join("");
		const current = payload.recommendations.length ? currentStepCard(payload.recommendations[0]) : "";
		const mayUseFlexibleSlots = !payload.recommendations.length || state.takenRecommendationKeys.size > 0;
		const flexibleSlots = mayUseFlexibleSlots
			? (payload.flexibleSlots || []).filter(
					(slot) => !state.takenRecommendationKeys.has(getRecommendationKey(slot))
				)
			: [];
		const flexibleItems = flexibleSlots.map(flexibleSlotCard).join("");
		const flexible = flexibleItems
			? `<details class="ocp-flexible"${state.flexibleOpen ? " open" : ""}>
				<summary>Other suitable openings (${flexibleSlots.length})</summary>
				<div class="ocp-flexible-body">
					<div class="ocp-flexible-note ocp-muted">Not reserved; CPR within range.</div>
					${flexibleItems}
				</div>
			</details>`
			: "";
		const unassigned = !payload.recommendations.length
			? payload.unassigned.map(unassignedCard).join("")
			: "";
		const missingCpr = payload.missingCpr
			? `<div class="ocp-card need-more"><div class="ocp-card-title">Missing CPR</div><div>No CPR data found.</div></div>`
			: "";
		const empty = !cards && !flexible && !unassigned && !missingCpr
			? `<div class="ocp-card"><div class="ocp-card-title">No assignment</div></div>`
			: "";

		return `
			${current}
			${cards}
			${unassigned}
			${flexible}
			${missingCpr}
			${empty}
		`;
	};

	const plannerStatusText = () => {
		if (state.progress) {
			return state.usingCachedPayload && state.lastPayload
				? "Checking update | Cached result shown"
				: state.progress;
		}
		const payload = state.lastPayload;
		const checkedAge = formatAge(state.lastCheckedAt);
		const cprMode = payload?.recommendationMode === "cpr";
		const modeSuffix = cprMode ? " | CPR" : "";
		if (payload?.noPlan) {
			const availability = payload.noPlanReason === "unavailable"
				? "Planner unavailable"
				: payload.noPlanReason === "failed"
					? "Generation failed"
					: payload.noPlanReason === "stale" ? "Fresh plan needed" : "No faction plan";
			const source = state.usingCachedPayload ? "Cached" : "Checked";
			return checkedAge ? `${source} ${checkedAge} | ${availability}${modeSuffix}` : `${availability}${modeSuffix}`;
		}
		if (!payload?.plannerGeneratedAt) return state.loading ? "Loading..." : "";
		const planAge = formatAge(payload.plannerGeneratedAt);
		const dataLabel = cprMode ? "OC data" : "Plan";
		if (state.usingCachedPayload) {
			return checkedAge ? `Cached ${checkedAge} | ${dataLabel} ${planAge || "saved"}${modeSuffix}` : `Cached | ${dataLabel} ${planAge || "saved"}${modeSuffix}`;
		}
		return checkedAge ? `Checked ${checkedAge} | ${dataLabel} ${planAge || "saved"}${modeSuffix}` : `${dataLabel} ${planAge || "saved"}${modeSuffix}`;
	};

	const compactPanelSummary = (payload) => {
		if (state.loading && !payload) return "Checking";
		if (state.error && !payload) return "Connection issue";
		if (payload?.noPlan) {
			if (payload.noPlanReason === "refreshing") return "Plan refreshing";
			if (payload.noPlanReason === "failed") return "Plan failed";
			if (payload.noPlanReason === "unavailable") return "Unavailable";
			return "No plan";
		}
		if (payload?.recommendationMode === "cpr") {
			const count = Number(payload.cprEligibleSlots?.length || 0);
			return `${count} CPR role${count === 1 ? "" : "s"}`;
		}
		const next = payload?.recommendations?.[0];
		if (next) {
			const step = Number(next.planningStep || 0);
			const role = next.position || next.role || "Next OC";
			return `${step ? `Step ${step}: ` : ""}${role}`;
		}
		const flexibleCount = Number(payload?.flexibleSlots?.length || 0);
		if (flexibleCount) return `${flexibleCount} suitable opening${flexibleCount === 1 ? "" : "s"}`;
		if (payload?.missingCpr) return "Missing CPR";
		return payload ? "No assignment" : "OC Planner";
	};

	const panelStateTone = () => {
		if (state.error) return "error";
		if (state.loading) return "loading";
		if (state.lastPayload && !state.lastPayload.noPlan) return "ready";
		return "idle";
	};

	const render = () => {
		if (!state.active || !isOcCrimesPage()) {
			removePanel();
			return;
		}

		syncNativeRoleStates();
		syncInteractiveState();
		let panel = document.getElementById(PANEL_ID);
		const mount = getInlineMount();
		if (!mount) {
			panel?.remove();
			lastRenderedMarkup = "";
			return;
		}
		if (!panel) {
			panel = document.createElement("section");
			panel.id = PANEL_ID;
			panel.setAttribute("aria-label", "Askelads OC Planner");
			lastRenderedMarkup = "";
			if (state.collapsed) panel.classList.add("collapsed");
		}
		if (panel.parentElement !== mount.parent || panel.nextElementSibling !== mount.before) {
			mount.parent.insertBefore(panel, mount.before);
		}

		const savedKey = getStoredKey();
		const backendConfigured = !/YOUR_BACKEND_HOST/i.test(getBackendBaseUrl());
		const collapsed = state.collapsed;
		const memberName =
			state.lastPayload?.memberName ||
			state.profile?.name ||
			"Askelads OC";
		const headerName = collapsed
			? `${memberName} - ${compactPanelSummary(getEffectivePayload())}`
			: `OC Planner - ${memberName}`;
		const statusText = plannerStatusText();
		const stateTone = panelStateTone();
		const feedback = state.targetFeedback;
		const lastHighlightRoleCount = getHighlightRecommendations(state.lastHighlightRecommendation).length;
		const highlightAgain = `<button class="ocp-button ocp-highlight-again" title="Highlight again"${!state.lastHighlightRecommendation || state.pendingHighlight ? " hidden" : ""}>${lastHighlightRoleCount > 1 ? "Find roles" : "Find role"}</button>`;
		const updateLink = scriptUpdateAvailable() && state.scriptInstallUrl
			? `<a class="ocp-update-link" href="${escapeHtml(state.scriptInstallUrl)}" target="_blank" rel="noreferrer" title="Install v${escapeHtml(state.latestScriptVersion)}">Update</a>`
			: "";
		const keyControls = savedKey
			? `
				<div class="ocp-row ocp-toolbar">
					<button class="ocp-button primary ocp-save-refresh">${state.loading ? "Loading" : "Refresh"}</button>
					<span class="ocp-toolbar-status" title="${escapeHtml(statusText)}">${escapeHtml(statusText)}</span>
				</div>
			`
			: `
				<div class="ocp-muted">Torn API key</div>
				<div class="ocp-row">
					<input class="ocp-input ocp-api-key" type="password" value="" aria-label="Torn API key" placeholder="Paste Torn API key">
					<button class="ocp-button primary ocp-save-refresh">${state.loading ? "Loading" : "Refresh"}</button>
				</div>
			`;
		const markup = `
			<div class="ocp-header">
				<div class="ocp-title-group">
					<div class="ocp-title-line">
						<span class="ocp-state-dot ${escapeHtml(stateTone)}" title="${escapeHtml(statusText || compactPanelSummary(getEffectivePayload()))}"></span>
						<button type="button" class="ocp-title" aria-expanded="${!collapsed}" aria-controls="${PANEL_ID}-body" title="${escapeHtml(headerName)}">${escapeHtml(headerName)}</button>
						<span class="ocp-version">v${escapeHtml(SCRIPT_VERSION)}</span>
						${updateLink}
					</div>
					<span class="ocp-target-feedback ${escapeHtml(feedback?.kind || "")}" aria-live="polite" title="${escapeHtml(feedback?.detail || feedback?.label || "")}"${feedback ? "" : " hidden"}>${escapeHtml(feedback?.label || "")}</span>
				</div>
				<div class="ocp-actions">
					<label class="ocp-sort-control">Sort
						<select class="ocp-sort" aria-label="Sort OCs" title="Joinable roles first, or open CPR matches when you cannot join. Then OCs with members first and shortest planning.">
							${SORT_OPTIONS.map(([mode, label]) => `<option value="${mode}"${state.sortMode === mode ? " selected" : ""}>${escapeHtml(label)}</option>`).join("")}
						</select>
					</label>
					${highlightAgain}
					<button class="ocp-button ocp-highlight-stop" title="Stop highlight"${state.pendingHighlight ? "" : " hidden"}>Stop</button>
					<button type="button" class="ocp-icon-button ocp-collapse" aria-expanded="${!collapsed}" aria-controls="${PANEL_ID}-body" aria-label="${collapsed ? "Expand OC Planner" : "Collapse OC Planner"}" title="${collapsed ? "Expand" : "Collapse"}">${collapsed ? "+" : "-"}</button>
				</div>
			</div>
			<div class="ocp-body" id="${PANEL_ID}-body">
				${backendConfigured ? "" : `<div class="ocp-error">Set BACKEND_BASE_URL in the userscript before using it.</div>`}
				${keyControls}
				${!savedKey && state.progress ? `<div class="ocp-status">${escapeHtml(state.progress)}</div>` : ""}
				${state.error ? `<div class="ocp-error">${escapeHtml(state.error)}</div>` : ""}
				${renderResults()}
				<details class="ocp-disclosure"${state.disclosureOpen ? " open" : ""}>
					<summary>${savedKey ? "Privacy" : "API key use"}</summary>
					<table>
						<tr><th>Local</th><td>API key and cached recommendation.</td></tr>
						<tr><th>Key</th><td>Sent only to Torn for profile lookup.</td></tr>
						<tr><th>Backend</th><td>Planner data and script check-in; never your key.</td></tr>
						<tr><th>Actions</th><td>Shows recommendations and blocks Join for long queues or out-of-range CPR in CPR mode. It never submits a join.</td></tr>
					</table>
					${savedKey ? `<div class="ocp-privacy-actions"><button class="ocp-button ocp-copy-diagnostics">Copy diagnostics</button><button class="ocp-button danger ocp-forget">Change key</button></div>` : ""}
				</details>
			</div>
		`;

		if (markup === lastRenderedMarkup) {
			syncTargetFeedbackElement();
			syncHighlightControls();
			syncRecommendationJoinCues();
			return;
		}
		const focusedToggle = panel.querySelector(".ocp-title:focus, .ocp-collapse:focus, .ocp-sort:focus");
		const focusedClass = focusedToggle?.classList.contains("ocp-sort") ? ".ocp-sort"
			: focusedToggle?.classList.contains("ocp-collapse") ? ".ocp-collapse" : ".ocp-title";
		panel.innerHTML = markup;
		lastRenderedMarkup = markup;
		panel.classList.toggle("collapsed", state.collapsed);
		if (focusedToggle) panel.querySelector(focusedClass)?.focus({ preventScroll: true });

		const toggleCollapsed = () => {
			setCollapsed(!state.collapsed);
		};
		panel.querySelector(".ocp-sort")?.addEventListener("change", event => {
			state.sortMode = normalizeSortMode(event.target.value);
			storage.set(SORT_STORAGE_KEY, state.sortMode);
			syncNativeRoleStates();
		});
		addTapHandler(panel.querySelector(".ocp-title"), toggleCollapsed);
		addTapHandler(panel.querySelector(".ocp-collapse"), (event) => {
			event.stopPropagation();
			toggleCollapsed();
		});
		panel.querySelectorAll(".ocp-update-link").forEach((link) => {
			["pointerdown", "touchend", "click"].forEach((eventName) => {
				link.addEventListener(eventName, (event) => event.stopPropagation());
			});
		});
		addTapHandler(panel.querySelector(".ocp-highlight-again"), (event) => {
			event.stopPropagation();
			queueHighlightRecommendation(state.lastHighlightRecommendation);
		});
		addTapHandler(panel.querySelector(".ocp-highlight-stop"), (event) => {
			event.stopPropagation();
			stopHighlightLock();
			setTargetFeedback("", "");
		});
		panel.querySelector(".ocp-disclosure")?.addEventListener("toggle", (event) => {
			state.disclosureOpen = !!event.currentTarget.open;
		});
		panel.querySelector(".ocp-flexible")?.addEventListener("toggle", (event) => {
			state.flexibleOpen = !!event.currentTarget.open;
		});
		panel.querySelectorAll(".ocp-card-link").forEach((link) => {
			const getLinkRecommendation = () => {
				const crimeId = String(link.dataset.ocpCrimeId || "");
				if (link.dataset.ocpTargetKind === "cpr-crime") {
					const eligibleRoles = (getEffectivePayload()?.cprEligibleSlots || []).filter(
						(slot) =>
							String(slot.crimeId || "") === crimeId &&
							!state.takenRecommendationKeys.has(getRecommendationKey(slot))
					);
					return {
						crimeId,
						crimeName: link.dataset.ocpCrimeName,
						eligibleRoles,
					};
				}
				return {
					crimeId,
					crimeName: link.dataset.ocpCrimeName,
					role: link.dataset.ocpRole,
					position: link.dataset.ocpPosition,
					roleImpactLabel: link.dataset.ocpRoleImpact,
				};
			};
			const prepareOcNavigation = () => {
				queueHighlightRecommendation(getLinkRecommendation());
			};
			link.addEventListener("pointerdown", prepareOcNavigation);
			link.addEventListener("click", () => {
				prepareOcNavigation();
			});
		});
		syncTargetFeedbackElement();
		syncHighlightControls();
		panel.querySelector(".ocp-save-refresh")?.addEventListener("click", () => refreshRecommendations(true));
		addTapHandler(panel.querySelector(".ocp-copy-diagnostics"), (event) => {
			event.stopPropagation();
			void copyDiagnostics();
		});
		panel.querySelector(".ocp-forget")?.addEventListener("click", () => {
			stopHighlightLock();
			state.requestVersion += 1;
			state.loading = false;
			storage.remove(STORAGE_KEY);
			storage.remove(PROFILE_STORAGE_KEY);
			clearCachedMemberPayload();
			state.profile = null;
			state.lastPlanner = null;
			state.lastPayload = null;
			state.takenRecommendationKeys.clear();
			state.targetFeedback = null;
			state.error = "Paste a new Torn API key.";
			state.progress = "";
			state.disclosureOpen = false;
			state.flexibleOpen = false;
			render();
		});
		panel.querySelector(".ocp-api-key")?.addEventListener("keydown", (event) => {
			if (event.key === "Enter") refreshRecommendations(true);
		});
		window.setTimeout(() => {
			syncRecommendationJoinCues();
		}, 0);
	};

	const start = () => {
		const key = getStoredKey();
		if (key) {
			state.profile = getCachedProfile(key);
			if (state.profile) hydrateCachedMemberPayload(key, state.profile);
		}
		state.active = isOcCrimesPage();
		render();
		if (state.active && key && !/YOUR_BACKEND_HOST/i.test(getBackendBaseUrl())) {
			refreshRecommendations(false);
		}
	};

	const syncPageActivation = () => {
		const shouldBeActive = isOcCrimesPage();
		if (state.active === shouldBeActive) {
			if (shouldBeActive) render();
			return;
		}

		state.active = shouldBeActive;
		if (!shouldBeActive) {
			removePanel();
			return;
		}

		render();
		if (
			getStoredKey() &&
			!/YOUR_BACKEND_HOST/i.test(getBackendBaseUrl()) &&
			isRefreshDue()
		) {
			refreshRecommendations(false);
		} else if (getStoredKey()) {
			scheduleAutoRefresh(getRefreshRemainingDelay());
		}
	};

	const nodeTouchesOcDom = (node) => {
		const element = node instanceof Element ? node : node?.parentElement;
		if (element?.id === PANEL_ID && !element.isConnected) return true;
		if (!element || isInsidePanel(element)) return false;
		const selector =
			`${INLINE_SCOPE_SELECTOR}, ${OC_ROOT_SELECTOR}, #${PANEL_ID}, a[href*='crimeId'], [data-crime-id], [data-crimeid], [data-oc-id], [class*='slot'], [class*='Slot'], [class*='crime'], [class*='Crime'], h1, h2, h3, h4, h5, h6, .${JOIN_CUE_BADGE_CLASS}`;
		return element.matches?.(selector) || !!element.querySelector?.(selector);
	};

	const queuePageDomSync = (delay = 250) => {
		if (!isForegroundOcView()) return;
		if (state.domSyncTimer) return;
		state.domSyncTimer = window.setTimeout(() => {
			state.domSyncTimer = undefined;
			if (!isForegroundOcView()) return;
			syncPageActivation();
			if (state.active) {
				syncRecommendationJoinCues();
			}
		}, delay);
	};

	const startPageObserver = () => {
		if (state.pageObserver || typeof MutationObserver !== "function" || !document.body) return;
		const cardAttributes = ["data-oc-id", "data-crime-name", "data-oc-name", "data-tier", "data-difficulty", "data-status", "data-oc-status", "data-crime-status", "hidden", "aria-hidden"];
		state.pageObserver = new MutationObserver((mutations) => {
			if (!isForegroundOcView()) return;
			const relevant = mutations.some((mutation) => {
				const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
				if (target?.closest(`[${ROLE_NOTICE_ATTRIBUTE}]`)) return false;
				if (mutation.type !== "childList") {
					if (["aria-selected", "aria-current"].includes(mutation.attributeName)) return !!target?.closest(OC_ROOT_SELECTOR);
					if (!target?.closest(NATIVE_CRIME)) return false;
					if (mutation.type === "characterData" && target.closest(`${NATIVE_ROLE_HEADER}, ${crimeNameSelector}`)) return true;
					return !!target.closest(`${NATIVE_PLANNING_CLOCK}, ${NATIVE_PLANNING_PROGRESS}`) ||
						(mutation.attributeName === "href" && !!target.closest(NATIVE_ROLE_BODY)) ||
						(["disabled", "aria-disabled"].includes(mutation.attributeName) && target.matches(NATIVE_JOIN_BUTTON)) ||
						cardAttributes.includes(mutation.attributeName);
				}
				return [...mutation.addedNodes, ...mutation.removedNodes].some(nodeTouchesOcDom) ||
					(!isInsidePanel(target) && !!target?.closest(`${OC_ROOT_SELECTOR}, [data-crime-id], [data-crimeid], [data-oc-id], [class*='slot'], [class*='Slot']`));
			});
			if (relevant) queuePageDomSync();
		});
		state.pageObserver.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ["style", "aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-label", "value", "max", "data-progress", "href", "disabled", "aria-disabled", "aria-selected", "aria-current", ...cardAttributes],
		});
	};

	window.addEventListener("hashchange", () => {
		syncPageActivation();
		queuePageDomSync(100);
		window.setTimeout(() => retryPendingHighlight(), 600);
		window.setTimeout(() => retryPendingHighlight(), 1600);
	});
	window.addEventListener("popstate", () => {
		syncPageActivation();
		queuePageDomSync(100);
		window.setTimeout(() => retryPendingHighlight(), 600);
		window.setTimeout(() => retryPendingHighlight(), 1600);
	});
	document.addEventListener("visibilitychange", resumeVisibleRefresh);
	window.addEventListener("focus", () => {
		if (!isForegroundOcView()) return;
		syncPageActivation();
		retryPendingHighlight();
	});
	// pushState/replaceState do not emit hashchange. Torn can use either during tab navigation.
	for (const method of ["pushState", "replaceState"]) {
		const original = window.history[method];
		window.history[method] = function (...args) {
			const result = original.apply(this, args);
			// Let Torn finish its synchronous navigation before touching the DOM.
			queuePageDomSync(0);
			return result;
		};
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", () => {
			startPageObserver();
			start();
		}, { once: true });
	} else {
		startPageObserver();
		start();
	}
})();
