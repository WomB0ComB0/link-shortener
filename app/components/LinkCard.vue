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
	<article
		data-spotlight=""
		class="group/tile spotlight console-tile-lift flex min-w-0 flex-col rounded-tile border border-hairline bg-surface-1 p-4 text-foreground @container md:p-5"
	>
		<div class="flex flex-1 flex-col gap-3">
			<!-- Short URL & actions -->
			<div class="flex items-start justify-between gap-2">
				<div class="flex min-w-0 flex-1 items-center gap-2">
					<span
						class="flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-surface-2 text-brand-ink"
					>
						<UIcon name="i-heroicons-link" class="size-4" aria-hidden="true" />
					</span>
					<code
						class="mono-token truncate rounded-md bg-brand-subtle px-2 py-1 text-brand-ink"
					>
						/{{ link.shortUrl }}
					</code>
				</div>

				<div class="flex shrink-0 items-center gap-1">
					<button
						v-if="showAnalytics"
						type="button"
						class="inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-2 tile-meta text-muted-foreground transition-colors duration-(--motion-fast) ease-standard hover:bg-surface-2 hover:text-foreground"
						aria-label="View link analytics"
						title="View analytics"
						@click="openAnalytics"
					>
						<UIcon name="i-heroicons-chart-bar" class="size-4" aria-hidden="true" />
					</button>
					<button
						v-if="manageable"
						type="button"
						:disabled="isMutating"
						class="inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-2 tile-meta text-muted-foreground transition-colors duration-(--motion-fast) ease-standard hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
						:aria-label="isLinkActive ? 'Pause link' : 'Activate link'"
						:title="isLinkActive ? 'Pause redirect' : 'Resume redirect'"
						@click="emit('toggleActive', link)"
					>
						<UIcon
							v-if="toggling"
							name="i-heroicons-arrow-path"
							class="size-4 animate-spin"
							aria-hidden="true"
						/>
						<UIcon
							v-else
							:name="isLinkActive ? 'i-heroicons-pause' : 'i-heroicons-play'"
							class="size-4"
							aria-hidden="true"
						/>
					</button>
					<button
						v-if="manageable"
						type="button"
						:disabled="isMutating"
						class="inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-2 tile-meta text-muted-foreground transition-colors duration-(--motion-fast) ease-standard hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
						aria-label="Edit link"
						title="Edit link"
						@click="emit('edit', link)"
					>
						<UIcon name="i-heroicons-pencil-square" class="size-4" aria-hidden="true" />
					</button>
					<button
						v-if="manageable"
						type="button"
						:disabled="isMutating"
						class="inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-2 tile-meta text-muted-foreground transition-colors duration-(--motion-fast) ease-standard hover:bg-down-tint hover:text-down disabled:cursor-not-allowed disabled:opacity-50"
						aria-label="Delete link"
						title="Delete link"
						@click="emit('delete', link)"
					>
						<UIcon name="i-heroicons-trash" class="size-4" aria-hidden="true" />
					</button>
					<button
						type="button"
						class="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 tile-meta transition-colors duration-(--motion-fast) ease-standard hover:bg-surface-2"
						:class="copied ? 'text-live' : 'text-muted-foreground hover:text-foreground'"
						@click="copyLink(link.shortUrl)"
					>
						<UIcon
							:name="copied ? 'i-heroicons-check' : 'i-heroicons-clipboard-document'"
							class="size-3.5 shrink-0"
							aria-hidden="true"
						/>
						<span>{{ copied ? "Copied" : "Copy" }}</span>
					</button>
				</div>
			</div>

			<!-- Original URL -->
			<div class="space-y-1.5">
				<div class="flex min-w-0 items-start gap-2">
					<UIcon
						name="i-heroicons-arrow-top-right-on-square"
						class="mt-0.5 size-3.5 shrink-0 text-faint"
						aria-hidden="true"
					/>
					<a
						:href="link.originalUrl"
						target="_blank"
						rel="noopener noreferrer"
						class="tile-sub min-w-0 flex-1 truncate text-muted-foreground transition-colors duration-(--motion-fast) ease-standard hover:text-brand-ink"
					>
						{{ link.originalUrl }}
					</a>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<LinkHealthBadge :href="link.originalUrl" />
					<span
						v-if="manageable"
						class="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 mono-token"
						:class="statusBadgeClass"
					>
						<StatusDot :tone="statusTone" :pulse="statusTone === 'live'" />
						<span>{{ statusLabel }}</span>
					</span>
					<span
						v-if="manageable && link.expiresAt && !isExpired"
						class="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface-2 px-1.5 py-0.5 mono-token text-faint"
					>
						<UIcon name="i-heroicons-calendar" class="size-3 shrink-0" aria-hidden="true" />
						<span>Exp {{ formatShortDate(link.expiresAt) }}</span>
					</span>
				</div>
			</div>

			<!-- Metadata -->
			<div
				class="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3 tile-meta text-faint"
			>
				<div class="flex items-center gap-1.5">
					<UIcon name="i-heroicons-clock" class="size-3.5 shrink-0" aria-hidden="true" />
					<span>{{ formatDate(link.createdAt) }}</span>
				</div>

				<div class="flex items-center gap-2.5">
					<div
						v-if="link.totalClicks !== undefined"
						class="flex items-center gap-1 text-muted-foreground"
					>
						<UIcon
							name="i-heroicons-cursor-arrow-rays"
							class="size-3.5 shrink-0"
							aria-hidden="true"
						/>
						<span>
							{{ formatClicks(link.totalClicks) }}
							{{ link.totalClicks === 1 ? "click" : "clicks" }}
						</span>
					</div>

					<span
						v-if="link.customAlias"
						class="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface-2 px-1.5 py-0.5 mono-token text-muted-foreground"
					>
						<UIcon name="i-heroicons-tag" class="size-3 shrink-0" aria-hidden="true" />
						<span>Custom</span>
					</span>

					<!-- Owner's public-feed switch -->
					<button
						v-if="canChangeVisibility"
						type="button"
						role="switch"
						:aria-checked="link.isPublic === true"
						:aria-busy="isMutating || undefined"
						:disabled="isMutating"
						:title="
							link.isPublic
								? 'Listed on the public feed: anyone can open the full destination. Switch off to make it private.'
								: 'Private: only you see it. Switch on to list it on the public feed.'
						"
						class="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-1.5 mono-token transition-colors duration-(--motion-fast) ease-standard hover:bg-surface-2 disabled:cursor-wait disabled:opacity-60"
						:class="link.isPublic ? 'text-brand-ink' : 'text-muted-foreground hover:text-foreground'"
						@click="requestVisibilityChange"
					>
						<span
							aria-hidden="true"
							class="relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full border transition-colors duration-(--motion-fast) ease-standard"
							:class="link.isPublic ? 'border-brand-ink/50 bg-brand-subtle' : 'border-hairline-strong bg-surface-2'"
						>
							<span
								class="absolute left-px size-2.5 rounded-full transition-transform duration-(--motion-fast) ease-standard"
								:class="link.isPublic ? 'translate-x-2.5 bg-brand-ink' : 'translate-x-0 bg-faint'"
							/>
						</span>
						<span>Public</span>
						<span class="sr-only">listing for /{{ link.shortUrl }}</span>
					</button>

					<span
						v-else-if="link.isPublic"
						class="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface-2 px-1.5 py-0.5 mono-token text-muted-foreground"
						title="Listed on the public feed"
					>
						<UIcon name="i-heroicons-globe-alt" class="size-3 shrink-0" aria-hidden="true" />
						<span>Public</span>
					</span>
				</div>
			</div>
		</div>
	</article>
</template>

<script lang="ts" setup>
import { computed, ref } from "vue";
import { useCopyToClipboard } from "../composables";
import type { EditableLink } from "./LinkEditModal.vue";
import type { StatusTone } from "./StatusDot.vue";

const props = defineProps<{
	link: EditableLink;
	showAnalytics?: boolean;
	/** Show edit, pause/activate, and delete controls (on the owner's own links only). */
	manageable?: boolean;
	/** An active/paused status change for this link is being saved. */
	toggling?: boolean;
	/** Show the owner's public-feed switch (on the owner's own links only). */
	canChangeVisibility?: boolean;
	/** A visibility change for this link is being saved. */
	visibilityBusy?: boolean;
	/** Any mutation (edit, delete, toggle, or visibility) is in flight for this link. */
	busy?: boolean;
}>();

const emit = defineEmits<{
	viewAnalytics: [link: { id: string; shortUrl: string }];
	/** The owner asked to list (`isPublic: true`) or unlist the link. */
	changeVisibility: [request: { id: string; isPublic: boolean }];
	edit: [link: EditableLink];
	delete: [link: EditableLink];
	toggleActive: [link: EditableLink];
}>();

const copied = ref(false);
const { copyToClipboard } = useCopyToClipboard();
const numberFormatter = new Intl.NumberFormat("en-US");

const isMutating = computed(() =>
	Boolean(props.busy || props.toggling || props.visibilityBusy),
);
const isLinkActive = computed(() => props.link.isActive !== false);
const isExpired = computed(() => {
	if (!props.link.expiresAt) return false;
	const d = new Date(props.link.expiresAt);
	return !Number.isNaN(d.getTime()) && d.getTime() <= Date.now();
});

const statusTone = computed<StatusTone>(() => {
	if (!isLinkActive.value) return "down";
	if (isExpired.value) return "ongoing";
	return "live";
});

const statusLabel = computed(() => {
	if (!isLinkActive.value) return "Paused";
	if (isExpired.value) return "Expired";
	return "Active";
});

const statusBadgeClass = computed(() => {
	if (!isLinkActive.value) return "bg-down-tint text-down";
	if (isExpired.value) return "bg-ongoing-tint text-ongoing";
	return "bg-live-tint text-live";
});

function formatShortDate(date: string | Date): string {
	const d = new Date(date);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
	});
}

function copyLink(shortUrl: string) {
	const baseUrl = window?.location?.origin || "http://localhost:3000";
	const fullUrl = `${baseUrl}/${shortUrl}`;
	copyToClipboard(fullUrl);

	copied.value = true;
	setTimeout(() => {
		copied.value = false;
	}, 2000);
}

function requestVisibilityChange() {
	emit("changeVisibility", {
		id: props.link.id,
		isPublic: props.link.isPublic !== true,
	});
}

function openAnalytics() {
	emit("viewAnalytics", {
		id: props.link.id,
		shortUrl: props.link.shortUrl,
	});
}

function formatClicks(count: number): string {
	return numberFormatter.format(count);
}

function formatDate(date: string | Date): string {
	const d = new Date(date);
	const now = new Date();
	const diffMs = now.getTime() - d.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "Just now";
	if (diffMins < 60) return `${diffMins}m ago`;
	if (diffHours < 24) return `${diffHours}h ago`;
	if (diffDays < 7) return `${diffDays}d ago`;

	return d.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}
</script>
