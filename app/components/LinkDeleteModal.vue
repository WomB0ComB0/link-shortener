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
		title="Delete Short Link"
		:description="`/${link.shortUrl}`"
		:ui="{
			overlay: 'bg-canvas/75 backdrop-blur-sm',
			content:
				'rounded-tile border border-hairline bg-surface-2 text-foreground shadow-raised divide-y divide-hairline',
			header: 'px-5 py-4',
			body: 'px-5 py-5',
			footer: 'px-5 py-4',
			title: 'tile-title-lg text-down',
			description: 'mono-token text-brand-ink mt-1',
		}"
	>
		<template #body>
			<div class="space-y-4">
				<div
					class="flex items-start gap-2.5 rounded-lg border border-down/30 bg-down-tint p-3.5 text-body-sm text-down"
				>
					<UIcon
						name="i-heroicons-exclamation-triangle"
						class="mt-0.5 size-4 shrink-0"
						aria-hidden="true"
					/>
					<span>
						This permanently deletes the short link and evicts its cached redirects. Existing visitors using this link will receive a 404.
					</span>
				</div>

				<div class="space-y-2 rounded-tile border border-hairline bg-surface-1 p-4">
					<div class="flex items-center justify-between gap-2">
						<code class="mono-token truncate rounded-md bg-brand-subtle px-2 py-1 text-brand-ink">
							/{{ link.shortUrl }}
						</code>
						<span
							v-if="link.totalClicks !== undefined"
							class="tile-meta text-muted-foreground"
						>
							{{ link.totalClicks }} {{ link.totalClicks === 1 ? "click" : "clicks" }}
						</span>
					</div>
					<p class="truncate tile-sub text-muted-foreground">
						{{ link.originalUrl }}
					</p>
				</div>

				<div
					v-if="error"
					role="alert"
					class="flex items-start gap-2 rounded-lg border border-down/30 bg-down-tint p-3 text-body-sm text-down"
				>
					<UIcon
						name="i-heroicons-exclamation-circle"
						class="mt-0.5 size-4 shrink-0"
						aria-hidden="true"
					/>
					<span>{{ error }}</span>
				</div>
			</div>
		</template>

		<template #footer>
			<div class="flex w-full justify-end gap-2">
				<button
					type="button"
					class="console-btn console-btn-outline"
					:disabled="deleting"
					@click="isOpen = false"
				>
					Cancel
				</button>
				<button
					type="button"
					class="console-btn console-btn-danger"
					:disabled="deleting"
					@click="confirmDelete"
				>
					<UIcon
						v-if="deleting"
						name="i-heroicons-arrow-path"
						class="size-4 animate-spin"
						aria-hidden="true"
					/>
					<UIcon
						v-else
						name="i-heroicons-trash"
						class="size-4 shrink-0"
						aria-hidden="true"
					/>
					<span>{{ deleting ? "Deleting…" : "Delete Link" }}</span>
				</button>
			</div>
		</template>
	</UModal>
</template>

<script lang="ts" setup>
import { ref, watch } from "vue";
import { useFetcher } from "../composables";

const props = defineProps<{
	link: {
		id: string;
		shortUrl: string;
		originalUrl: string;
		totalClicks?: number;
	};
	modelValue: boolean;
}>();

const emit = defineEmits<{
	(e: "update:modelValue", value: boolean): void;
	(e: "deleted", id: string): void;
	(e: "busyChange", busy: boolean): void;
}>();

const { delete: fetchDelete, FetcherError } = useFetcher();
const toast = useToast();

const isOpen = ref(props.modelValue);
const deleting = ref(false);
const error = ref("");

watch(
	() => props.modelValue,
	(value) => {
		isOpen.value = value;
		if (value) {
			error.value = "";
		}
	},
	{ immediate: true },
);

watch(isOpen, (value) => {
	// Keep modal locked while a DELETE is in flight so another mutation cannot overlap
	if (!value && deleting.value) {
		isOpen.value = true;
		return;
	}
	emit("update:modelValue", value);
});

async function confirmDelete() {
	if (deleting.value) return;

	deleting.value = true;
	emit("busyChange", true);
	error.value = "";

	try {
		await fetchDelete<{ deleted: boolean; id: string; shortUrl: string }>(
			"/api/links/delete",
			{
				retries: 0,
				timeout: 10000,
			},
			{ id: props.link.id },
		);

		emit("deleted", props.link.id);
		toast.add({
			title: "Link deleted",
			description: `/${props.link.shortUrl} has been removed.`,
			color: "success",
		});
		isOpen.value = false;
	} catch (err: any) {
		if (err instanceof FetcherError && err.status === 404) {
			// Already deleted (e.g. another tab): converge dashboard state cleanly.
			emit("deleted", props.link.id);
			isOpen.value = false;
			return;
		}
		if (err instanceof FetcherError) {
			const data = err.responseData as Record<string, unknown> | undefined;
			error.value =
				(typeof data?.message === "string" && data.message) ||
				err.message ||
				"Failed to delete link.";
		} else {
			error.value = err?.message || "Failed to delete link.";
		}
	} finally {
		deleting.value = false;
		emit("busyChange", false);
	}
}
</script>
