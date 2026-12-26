<!--
 Copyright 2026 Mike Odnis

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
	<UModal
		v-model:open="isOpen"
		title="Edit Short Link"
		:description="`/${link.shortUrl}`"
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
			<form id="edit-short-link-form" class="space-y-5" @submit.prevent="submitUpdate">
				<!-- Immutable Short Code Preview -->
				<div class="rounded-lg border border-hairline bg-canvas px-3.5 py-2.5">
					<div class="flex items-center justify-between gap-2">
						<span class="label-mono text-faint">Short URL</span>
						<span class="tile-meta text-faint">Immutable once minted</span>
					</div>
					<code class="mt-1 block truncate mono-token text-brand-ink">
						links.mikeodnis.dev/{{ link.shortUrl }}
					</code>
				</div>

				<!-- Original URL -->
				<div>
					<div class="mb-1.5 flex items-baseline justify-between gap-2">
						<label for="edit-original-url" class="tile-label text-foreground">
							Destination URL <span class="text-down">*</span>
						</label>
						<span v-if="parsedUrl" class="mono-token text-live">
							{{ parsedUrl.protocol.replace(":", "").toUpperCase() }} · {{ parsedUrl.hostname }}
						</span>
						<span v-else-if="originalUrl.trim()" class="mono-token text-ongoing">
							Include https://
						</span>
					</div>
					<div class="console-field-shell">
						<span class="flex items-center pl-3 text-faint" aria-hidden="true">
							<UIcon name="i-heroicons-globe-alt" class="size-4" />
						</span>
						<input
							id="edit-original-url"
							v-model="originalUrl"
							type="url"
							placeholder="https://example.com/destination"
							:disabled="saving"
							autocomplete="off"
							required
						/>
					</div>
					<p
						v-if="urlChanged"
						class="mt-1.5 tile-meta text-muted-foreground"
					>
						Changing the destination re-runs the 9-stage security verification pipeline.
					</p>
				</div>

				<!-- Redirect Status -->
				<div>
					<div class="mb-1.5 flex items-baseline justify-between gap-2">
						<span class="tile-label text-foreground">Redirect Status</span>
						<span class="tile-meta text-faint">
							{{ isActive ? "Responds with 302 redirect" : "Paused · returns 410 Gone" }}
						</span>
					</div>
					<div
						role="radiogroup"
						aria-label="Redirect status"
						class="grid grid-cols-2 gap-2"
					>
						<button
							type="button"
							role="radio"
							:aria-checked="isActive"
							:disabled="saving"
							class="flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-md border px-3 py-2 tile-label transition-colors"
							:class="
								isActive
									? 'border-live/40 bg-live-tint text-live'
									: 'border-hairline bg-surface-1 text-muted-foreground hover:border-hairline-strong hover:text-foreground'
							"
							@click="isActive = true"
						>
							<StatusDot :tone="isActive ? 'live' : 'idle'" :pulse="isActive" />
							<span>Active</span>
						</button>
						<button
							type="button"
							role="radio"
							:aria-checked="!isActive"
							:disabled="saving"
							class="flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-md border px-3 py-2 tile-label transition-colors"
							:class="
								!isActive
									? 'border-down/40 bg-down-tint text-down'
									: 'border-hairline bg-surface-1 text-muted-foreground hover:border-hairline-strong hover:text-foreground'
							"
							@click="isActive = false"
						>
							<StatusDot :tone="!isActive ? 'down' : 'idle'" />
							<span>Paused</span>
						</button>
					</div>
				</div>

				<!-- Public Feed Visibility -->
				<div>
					<div class="mb-1.5 flex items-baseline justify-between gap-2">
						<span class="tile-label text-foreground">Feed Visibility</span>
						<span class="tile-meta text-faint">
							{{ isPublic ? "Listed on public home feed" : "Private · only visible to you" }}
						</span>
					</div>
					<div
						role="radiogroup"
						aria-label="Feed visibility"
						class="grid grid-cols-2 gap-2"
					>
						<button
							type="button"
							role="radio"
							:aria-checked="!isPublic"
							:disabled="saving"
							class="flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-md border px-3 py-2 tile-label transition-colors"
							:class="
								!isPublic
									? 'border-brand-edge bg-brand-subtle text-brand-ink'
									: 'border-hairline bg-surface-1 text-muted-foreground hover:border-hairline-strong hover:text-foreground'
							"
							@click="isPublic = false"
						>
							<UIcon name="i-heroicons-lock-closed" class="size-3.5 shrink-0" aria-hidden="true" />
							<span>Private</span>
						</button>
						<button
							type="button"
							role="radio"
							:aria-checked="isPublic"
							:disabled="saving"
							class="flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-md border px-3 py-2 tile-label transition-colors"
							:class="
								isPublic
									? 'border-brand-edge bg-brand-subtle text-brand-ink'
									: 'border-hairline bg-surface-1 text-muted-foreground hover:border-hairline-strong hover:text-foreground'
							"
							@click="isPublic = true"
						>
							<UIcon name="i-heroicons-globe-alt" class="size-3.5 shrink-0" aria-hidden="true" />
							<span>Public</span>
						</button>
					</div>
				</div>

				<!-- Expiration Date -->
				<div>
					<div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
						<label for="edit-expires-at" class="tile-label text-foreground">
							Expires At <span class="text-faint">(Optional)</span>
						</label>
						<div class="flex flex-wrap items-center gap-1.5">
							<button
								v-for="preset in EXPIRY_PRESETS"
								:key="preset.id"
								type="button"
								class="console-chip"
								:class="activePreset === preset.id && 'console-chip-active'"
								:disabled="saving"
								@click="applyExpiryPreset(preset)"
							>
								{{ preset.label }}
							</button>
						</div>
					</div>
					<div class="console-field-shell">
						<span class="flex items-center pl-3 text-faint" aria-hidden="true">
							<UIcon name="i-heroicons-clock" class="size-4" />
						</span>
						<input
							id="edit-expires-at"
							v-model="expiresAt"
							type="datetime-local"
							:disabled="saving"
							@input="activePreset = null"
						/>
					</div>
				</div>

				<!-- Error Alert -->
				<div
					v-if="error"
					role="alert"
					class="flex items-start justify-between gap-3 rounded-lg border border-down/30 bg-down-tint p-3.5 text-body-sm text-down"
				>
					<div class="flex items-start gap-2">
						<UIcon
							name="i-heroicons-exclamation-circle"
							class="mt-0.5 size-4 shrink-0"
							aria-hidden="true"
						/>
						<span>{{ error }}</span>
					</div>
					<button
						type="button"
						class="shrink-0 cursor-pointer rounded p-0.5 text-down/80 transition-colors hover:text-down"
						aria-label="Dismiss error"
						@click="error = ''"
					>
						<UIcon name="i-heroicons-x-mark" class="size-4" aria-hidden="true" />
					</button>
				</div>
			</form>
		</template>

		<template #footer>
			<div class="flex w-full items-center justify-between gap-2">
				<span class="tile-meta text-faint">
					{{ hasChanges ? "Unsaved changes" : "No changes" }}
				</span>
				<div class="flex items-center gap-2">
					<button
						type="button"
						class="console-btn console-btn-outline"
						:disabled="saving"
						@click="isOpen = false"
					>
						Cancel
					</button>
					<button
						type="submit"
						form="edit-short-link-form"
						class="console-btn console-btn-primary"
						:disabled="saving || !canSubmit"
					>
						<UIcon
							v-if="saving"
							name="i-heroicons-arrow-path"
							class="size-4 animate-spin"
							aria-hidden="true"
						/>
						<span>{{ saving ? "Saving…" : "Save Changes" }}</span>
					</button>
				</div>
			</div>
		</template>
	</UModal>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from "vue";
import { useFetcher } from "../composables";

export interface EditableLink {
	id: string;
	shortUrl: string;
	originalUrl: string;
	customAlias?: string | null;
	createdAt: string | Date;
	isActive?: boolean;
	isPublic?: boolean;
	expiresAt?: string | Date | null;
	totalClicks?: number;
}

export interface UpdatedLinkPayload {
	id: string;
	shortUrl: string;
	originalUrl: string;
	customAlias?: string;
	isActive: boolean;
	isPublic?: boolean;
	expiresAt?: string;
	createdAt: string;
	degradedChecks?: readonly string[];
}

const props = defineProps<{
	link: EditableLink;
	modelValue: boolean;
}>();

const emit = defineEmits<{
	(e: "update:modelValue", value: boolean): void;
	(e: "updated", link: UpdatedLinkPayload): void;
	(e: "busyChange", busy: boolean): void;
}>();

const { patch: fetchPatch, FetcherError } = useFetcher();
const toast = useToast();

const isOpen = ref(props.modelValue);
const originalUrl = ref("");
const isActive = ref(true);
const isPublic = ref(false);
const expiresAt = ref("");
const activePreset = ref<string | null>(null);
const saving = ref(false);
const error = ref("");

interface ExpiryPreset {
	readonly id: string;
	readonly label: string;
	readonly hours: number | null;
}

const EXPIRY_PRESETS: readonly ExpiryPreset[] = [
	{ id: "24h", label: "24h", hours: 24 },
	{ id: "7d", label: "7d", hours: 24 * 7 },
	{ id: "30d", label: "30d", hours: 24 * 30 },
	{ id: "none", label: "Never", hours: null },
];

function toDateTimeLocalValue(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function hydrateFromProp(link: EditableLink) {
	originalUrl.value = link.originalUrl;
	isActive.value = link.isActive !== false;
	isPublic.value = link.isPublic === true;
	if (link.expiresAt) {
		const d = new Date(link.expiresAt);
		expiresAt.value = Number.isNaN(d.getTime()) ? "" : toDateTimeLocalValue(d);
		activePreset.value = null;
	} else {
		expiresAt.value = "";
		activePreset.value = "none";
	}
	error.value = "";
}

watch(
	() => [props.modelValue, props.link] as const,
	([open, link]) => {
		isOpen.value = open;
		if (open) {
			hydrateFromProp(link);
		}
	},
	{ immediate: true },
);

watch(isOpen, (value) => {
	// Keep modal locked while a PATCH is in flight so another mutation cannot overlap
	if (!value && saving.value) {
		isOpen.value = true;
		return;
	}
	emit("update:modelValue", value);
});

function applyExpiryPreset(preset: ExpiryPreset): void {
	activePreset.value = preset.id;
	if (preset.hours === null) {
		expiresAt.value = "";
		return;
	}
	const target = new Date(Date.now() + preset.hours * 3600 * 1000);
	expiresAt.value = toDateTimeLocalValue(target);
}

const parsedUrl = computed<URL | null>(() => {
	const value = originalUrl.value.trim();
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
});

const initialExpiresLocal = computed(() => {
	if (!props.link.expiresAt) return "";
	const d = new Date(props.link.expiresAt);
	return Number.isNaN(d.getTime()) ? "" : toDateTimeLocalValue(d);
});

const urlChanged = computed(
	() => originalUrl.value.trim() !== props.link.originalUrl.trim(),
);
const activeChanged = computed(
	() => isActive.value !== (props.link.isActive !== false),
);
const publicChanged = computed(
	() => isPublic.value !== (props.link.isPublic === true),
);
const expiryChanged = computed(
	() => expiresAt.value !== initialExpiresLocal.value,
);

const hasChanges = computed(
	() =>
		urlChanged.value ||
		activeChanged.value ||
		publicChanged.value ||
		expiryChanged.value,
);

const canSubmit = computed(() => hasChanges.value && Boolean(parsedUrl.value));

async function submitUpdate() {
	if (!canSubmit.value || saving.value) return;

	saving.value = true;
	emit("busyChange", true);
	error.value = "";

	try {
		const payload: Record<string, unknown> = { id: props.link.id };
		if (urlChanged.value) {
			payload.originalUrl = originalUrl.value.trim();
		}
		if (activeChanged.value) {
			payload.isActive = isActive.value;
		}
		if (publicChanged.value) {
			payload.isPublic = isPublic.value;
		}
		if (expiryChanged.value) {
			payload.expiresAt = expiresAt.value
				? new Date(expiresAt.value).toISOString()
				: null;
		}

		const updated = await fetchPatch<UpdatedLinkPayload>(
			"/api/links/update",
			payload,
			{
				retries: 0,
				timeout: 15000,
			},
		);

		emit("updated", updated);
		toast.add({
			title: "Link updated",
			description: `/${updated.shortUrl} saved and redirect cache refreshed.`,
			color: "success",
		});
		isOpen.value = false;
	} catch (err: any) {
		if (err instanceof FetcherError) {
			const data = err.responseData as Record<string, unknown> | undefined;
			error.value =
				(typeof data?.message === "string" && data.message) ||
				err.message ||
				"Failed to update link.";
		} else {
			error.value = err?.message || "Failed to update link.";
		}
	} finally {
		saving.value = false;
		emit("busyChange", false);
	}
}
</script>
