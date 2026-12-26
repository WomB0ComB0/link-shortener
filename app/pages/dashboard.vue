<!--
 Copyright 2025 Mike Odnis

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

<template>
	<PageShell
		eyebrow="Workspace"
		title="Your Links"
		description="Manage your shortened links and inspect real-time click analytics."
	>
		<template #actions>
			<NuxtLink to="/create" class="console-btn console-btn-primary">
				<UIcon name="i-heroicons-plus" class="size-4 shrink-0" aria-hidden="true" />
				<span>Create Link</span>
			</NuxtLink>
			<NuxtLink to="/keys" class="console-btn console-btn-outline">
				<UIcon name="i-heroicons-key" class="size-4 shrink-0" aria-hidden="true" />
				<span>API Keys</span>
			</NuxtLink>
			<button
				type="button"
				class="console-btn console-btn-ghost"
				@click="handleLogout"
			>
				<UIcon
					name="i-heroicons-arrow-left-on-rectangle"
					class="size-4 shrink-0"
					aria-hidden="true"
				/>
				<span>Logout</span>
			</button>
		</template>

		<template #stats>
			<StatStrip
				aria-label="Your links summary"
				:loading="loading"
				:placeholder-count="4"
				:items="statItems"
			/>
		</template>

		<!-- A visibility change failed and was undone -->
		<div
			v-if="visibilityError"
			role="alert"
			class="mb-4 flex items-start justify-between gap-3 rounded-tile border border-down/30 bg-down-tint p-4 text-body-sm text-down"
		>
			<div class="flex items-start gap-2.5">
				<UIcon
					name="i-heroicons-exclamation-circle"
					class="mt-0.5 size-4 shrink-0"
					aria-hidden="true"
				/>
				<span>{{ visibilityError }}</span>
			</div>
			<button
				type="button"
				class="shrink-0 cursor-pointer rounded p-0.5 text-down/80 transition-colors hover:text-down"
				aria-label="Dismiss error"
				@click="visibilityError = ''"
			>
				<UIcon name="i-heroicons-x-mark" class="size-4" aria-hidden="true" />
			</button>
		</div>

		<!-- Error State -->
		<DataErrorCard
			v-if="loadError && !loading"
			title="Could not load your links"
			:message="loadError"
			:retrying="loading"
			@retry="reloadUserLinks"
		/>

		<template v-else-if="loading || userLinks.length > 0">
			<!-- Search & Status Filter Bar -->
			<div
				v-if="!loading && userLinks.length > 0"
				class="flex flex-col gap-3 rounded-tile border border-hairline bg-surface-1 p-3 sm:flex-row sm:items-center sm:justify-between"
			>
				<div class="console-field-shell sm:max-w-sm">
					<span class="flex items-center pl-3 text-faint" aria-hidden="true">
						<UIcon name="i-heroicons-magnifying-glass" class="size-4" />
					</span>
					<input
						v-model="searchQuery"
						type="search"
						placeholder="Search by alias or URL…"
						aria-label="Search your links"
						autocomplete="off"
					/>
				</div>

				<div
					role="group"
					aria-label="Filter links by status"
					class="flex flex-wrap items-center gap-1.5"
				>
					<button
						v-for="option in STATUS_FILTERS"
						:key="option.id"
						type="button"
						class="console-chip"
						:class="statusFilter === option.id && 'console-chip-active'"
						@click="statusFilter = option.id"
					>
						{{ option.label }}
					</button>
				</div>
			</div>

			<!-- Filtered Empty State -->
			<div
				v-if="!loading && filteredLinks.length === 0"
				class="rounded-tile border border-hairline bg-surface-1 px-6 py-12 text-center"
			>
				<p class="tile-title text-foreground">No matching links</p>
				<p class="mt-1 tile-sub text-muted-foreground">
					Try clearing your search or status filter.
				</p>
				<div class="mt-4">
					<button
						type="button"
						class="console-btn console-btn-outline"
						@click="resetFilters"
					>
						Clear filters
					</button>
				</div>
			</div>

			<!-- Links Grid -->
			<LinksGrid
				v-else
				:links="filteredLinks"
				:show-analytics="true"
				:manageable="true"
				:toggling-id="togglingId"
				:loading="loading"
				:skeleton-count="6"
				:can-change-visibility="true"
				:visibility-busy-ids="visibilityBusyIds"
				:mutating-ids="busyLinkIds"
				@change-visibility="handleVisibilityChange"
				@link-updated="handleLinkUpdated"
				@link-deleted="handleLinkDeleted"
				@toggle-active="handleToggleActive"
				@modal-busy-change="modalBusyId = $event"
			/>
		</template>

		<!-- Empty State -->
		<div
			v-else
			class="rounded-tile border border-hairline bg-surface-1 px-6 py-16 text-center"
		>
			<div
				class="mx-auto mb-4 flex size-12 items-center justify-center rounded-tile border border-hairline bg-surface-2 text-faint"
			>
				<UIcon name="i-heroicons-link-slash" class="size-6" aria-hidden="true" />
			</div>
			<h2 class="tile-title-lg text-foreground">No links yet</h2>
			<p class="mx-auto mt-1.5 max-w-[42ch] text-body-sm text-muted-foreground">
				Create your first short link to start tracking clicks and referrers.
			</p>
			<div class="mt-6">
				<NuxtLink to="/create" class="console-btn console-btn-primary">
					<UIcon name="i-heroicons-plus" class="size-4 shrink-0" aria-hidden="true" />
					<span>Create Link</span>
				</NuxtLink>
			</div>
		</div>

		<!-- Listing a link publicly shows its destination to anyone: confirm first -->
		<UModal
			v-model:open="confirmPublicOpen"
			title="List this link publicly?"
			:description="pendingPublicLink ? `/${pendingPublicLink.shortUrl}` : ''"
			:ui="{
				overlay: 'bg-canvas/75 backdrop-blur-sm',
				content:
					'rounded-tile border border-hairline bg-surface-2 text-foreground shadow-raised divide-y divide-hairline',
				header: 'px-5 py-4',
				body: 'px-5 py-5',
				footer: 'px-5 py-4',
				title: 'tile-title-lg text-foreground',
				description: 'mono-token text-brand-ink mt-1',
			}"
		>
			<template #body>
				<div class="space-y-3 text-body-sm text-muted-foreground">
					<p>
						It will be listed on the home page, and anyone who opens it reaches
						the full destination URL:
					</p>
					<code
						class="mono-token block break-all rounded-md border border-hairline bg-canvas px-3 py-2 text-foreground"
					>
						{{ pendingPublicLink?.originalUrl }}
					</code>
					<p>Leave it private if that URL holds a token or anything secret.</p>
				</div>
			</template>

			<template #footer>
				<div class="flex w-full justify-end gap-2">
					<button
						type="button"
						class="console-btn console-btn-outline"
						@click="pendingPublicLink = null"
					>
						Keep private
					</button>
					<button
						type="button"
						class="console-btn console-btn-primary"
						@click="confirmListPublicly"
					>
						<UIcon name="i-heroicons-globe-alt" class="size-4 shrink-0" aria-hidden="true" />
						<span>List publicly</span>
					</button>
				</div>
			</template>
		</UModal>
	</PageShell>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref } from "vue";
import type {
	EditableLink,
	UpdatedLinkPayload,
} from "../components/LinkEditModal.vue";
import { useAuth, useFetcher, useLinkVisibility } from "../composables";
import { PAGE_CARDS } from "../constants/page-cards";

type StatusFilter = "all" | "active" | "paused" | "public";

const STATUS_FILTERS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
	{ id: "all", label: "All" },
	{ id: "active", label: "Active" },
	{ id: "paused", label: "Paused" },
	{ id: "public", label: "Public" },
];
const { get: fetchGet, patch: fetchPatch, FetcherError } = useFetcher();
const { isAuthenticated, logout, syncFromStorage } = useAuth();
const router = useRouter();
const toast = useToast();

const userLinks = ref<EditableLink[]>([]);
const loading = ref(true);
const loadError = ref("");
const searchQuery = ref("");
const statusFilter = ref<StatusFilter>("all");
const togglingId = ref<string | null>(null);
const modalBusyId = ref<string | null>(null);

const activeLinksCount = computed(
	() => userLinks.value.filter((link) => link.isActive !== false).length,
);

const {
	busyIds: visibilityBusyIds,
	error: visibilityError,
	setVisibility,
} = useLinkVisibility(
	userLinks,
	(id, isPublic) =>
		fetchPatch<{ isPublic?: boolean }>(
			"/api/links/update",
			{ id, isPublic },
			{ retries: 0, timeout: 10000 },
		),
	{
		isBusy: (id) => togglingId.value === id || modalBusyId.value === id,
	},
);

/** All link IDs that currently have a mutation in flight (serialized per link). */
const busyLinkIds = computed<ReadonlySet<string>>(() => {
	const next = new Set(visibilityBusyIds.value);
	if (togglingId.value) next.add(togglingId.value);
	if (modalBusyId.value) next.add(modalBusyId.value);
	return next;
});

function isLinkBusy(id: string): boolean {
	return busyLinkIds.value.has(id);
}

/** The link waiting for the owner to confirm listing it publicly. */
const pendingPublicLink = ref<{
	id: string;
	shortUrl: string;
	originalUrl: string;
} | null>(null);

const confirmPublicOpen = computed({
	get: () => pendingPublicLink.value !== null,
	set: (open: boolean) => {
		if (!open) pendingPublicLink.value = null;
	},
});

async function changeVisibility(id: string, isPublic: boolean) {
	const result = await setVisibility(id, isPublic);
	if (
		!result.ok &&
		result.error instanceof FetcherError &&
		result.error.status === 401
	) {
		await handleLogout();
	}
}

// Listing asks first, since it shows the destination to anyone; unlisting does not
function handleVisibilityChange(request: { id: string; isPublic: boolean }) {
	if (isLinkBusy(request.id)) return;
	if (!request.isPublic) {
		void changeVisibility(request.id, false);
		return;
	}
	const link = userLinks.value.find((candidate) => candidate.id === request.id);
	pendingPublicLink.value = link
		? { id: link.id, shortUrl: link.shortUrl, originalUrl: link.originalUrl }
		: null;
}

async function confirmListPublicly() {
	const link = pendingPublicLink.value;
	pendingPublicLink.value = null;
	if (link && !isLinkBusy(link.id)) await changeVisibility(link.id, true);
}

const totalClicks = computed(() =>
	userLinks.value.reduce(
		(sum, link) =>
			sum + (typeof link.totalClicks === "number" ? link.totalClicks : 0),
		0,
	),
);

const customAliases = computed(
	() => userLinks.value.filter((link) => Boolean(link.customAlias)).length,
);

const filteredLinks = computed(() => {
	const q = searchQuery.value.trim().toLowerCase();
	return userLinks.value.filter((link) => {
		const isLinkActive = link.isActive !== false;
		if (statusFilter.value === "active" && !isLinkActive) return false;
		if (statusFilter.value === "paused" && isLinkActive) return false;
		if (statusFilter.value === "public" && link.isPublic !== true) return false;
		if (!q) return true;
		return (
			link.shortUrl.toLowerCase().includes(q) ||
			link.originalUrl.toLowerCase().includes(q) ||
			(link.customAlias ?? "").toLowerCase().includes(q)
		);
	});
});

const statItems = computed(() => [
	{
		label: userLinks.value.length === 1 ? "link" : "links",
		value: loadError.value ? null : userLinks.value.length,
	},
	{
		label: "active",
		value: loadError.value ? null : activeLinksCount.value,
	},
	{
		label: "total clicks",
		value: loadError.value ? null : totalClicks.value,
	},
	{
		label: "custom aliases",
		value: loadError.value ? null : customAliases.value,
	},
]);

onMounted(async () => {
	if (import.meta.client) {
		await syncFromStorage();
		if (isAuthenticated.value) {
			await fetchUserLinks();
		} else {
			loading.value = false;
			router.push("/auth");
		}
	}
});

function resetFilters() {
	searchQuery.value = "";
	statusFilter.value = "all";
}

async function reloadUserLinks() {
	await fetchUserLinks();
}

async function fetchUserLinks() {
	loading.value = true;
	loadError.value = "";
	try {
		const links = await fetchGet<EditableLink[]>("/api/links/me", {
			retries: 2,
			timeout: 10000,
		});
		userLinks.value = Array.isArray(links) ? links : [];
	} catch (err: any) {
		console.error("Failed to fetch user links:", err);
		if (err instanceof FetcherError && err.status === 401) {
			await handleLogout();
			return;
		}
		loadError.value =
			err?.message || "Failed to load your links. Please try again.";
	} finally {
		loading.value = false;
	}
}

function handleLinkUpdated(updated: UpdatedLinkPayload) {
	const index = userLinks.value.findIndex((item) => item.id === updated.id);
	if (index === -1) return;
	const current = userLinks.value[index];
	if (!current) return;
	userLinks.value[index] = {
		...current,
		shortUrl: updated.shortUrl,
		originalUrl: updated.originalUrl,
		customAlias: updated.customAlias ?? null,
		isActive: updated.isActive,
		isPublic: updated.isPublic ?? current.isPublic,
		expiresAt: updated.expiresAt ?? null,
	};
}

function handleLinkDeleted(id: string) {
	if (pendingPublicLink.value?.id === id) {
		pendingPublicLink.value = null;
	}
	userLinks.value = userLinks.value.filter((item) => item.id !== id);
}

async function handleToggleActive(link: EditableLink) {
	if (togglingId.value || isLinkBusy(link.id)) return;
	const nextActive = link.isActive === false;
	togglingId.value = link.id;
	try {
		const updated = await fetchPatch<UpdatedLinkPayload>(
			"/api/links/update",
			{
				id: link.id,
				isActive: nextActive,
			},
			{
				retries: 1,
				timeout: 10000,
			},
		);
		handleLinkUpdated(updated);
		toast.add({
			title: nextActive ? "Link activated" : "Link paused",
			description: nextActive
				? `/${updated.shortUrl} is live again.`
				: `/${updated.shortUrl} is paused (returns 410 Gone).`,
			color: "success",
		});
	} catch (err: any) {
		if (err instanceof FetcherError && err.status === 401) {
			await handleLogout();
			return;
		}
		toast.add({
			title: "Failed to update status",
			description: err?.message || "Please try again.",
			color: "error",
		});
	} finally {
		togglingId.value = null;
	}
}

async function handleLogout() {
	userLinks.value = [];
	await logout();
	router.push("/");
}

usePageSeo({
	...PAGE_CARDS.dashboard,
	path: "/dashboard",
	noIndex: true,
});
</script>
