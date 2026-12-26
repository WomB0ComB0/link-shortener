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
	<div
		:aria-busy="loading || undefined"
		class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 md:gap-4"
	>
		<span v-if="loading" class="sr-only" role="status">Loading links…</span>
		<template v-if="loading">
			<div
				v-for="n in skeletonCount"
				:key="`skeleton-${n}`"
				aria-hidden="true"
				data-placeholder=""
				class="flex flex-col gap-3 rounded-tile border border-hairline bg-surface-1 p-4 md:p-5"
			>
				<!-- Mirrors LinkCard row 1: icon + short code + copy button -->
				<div class="flex items-start justify-between gap-2">
					<div class="flex min-w-0 flex-1 items-center gap-2">
						<SkeletonBox class="size-7 shrink-0 rounded-md" />
						<SkeletonBox class="h-6 w-28 rounded-md" />
					</div>
					<SkeletonBox class="h-7 w-16 shrink-0 rounded-md" />
				</div>
				<!-- Mirrors LinkCard row 2: external icon + destination URL -->
				<div class="flex items-center gap-2">
					<SkeletonBox class="size-3.5 shrink-0 rounded-sm" />
					<SkeletonBox class="h-4 w-4/5 rounded-sm" />
				</div>
				<!-- Mirrors LinkCard row 3: hairline footer with date + clicks -->
				<div class="mt-auto flex items-center justify-between gap-2 border-t border-hairline pt-3">
					<SkeletonBox class="h-3.5 w-20 rounded-sm" />
					<SkeletonBox class="h-3.5 w-16 rounded-sm" />
				</div>
			</div>
		</template>

		<template v-else>
			<LinkCard
				v-for="link in links"
				:key="link.id"
				:link="link"
				:show-analytics="showAnalytics"
				:manageable="manageable"
				:toggling="togglingId === link.id"
				:can-change-visibility="canChangeVisibility"
				:visibility-busy="visibilityBusyIds?.has(link.id) ?? false"
				:busy="isLinkBusy(link.id)"
				@view-analytics="handleViewAnalytics"
				@change-visibility="emit('changeVisibility', $event)"
				@edit="handleEdit"
				@delete="handleDelete"
				@toggle-active="emit('toggleActive', $event)"
			/>
		</template>

		<LinkAnalytics
			v-if="selectedLink"
			v-model="showAnalyticsModal"
			:link="selectedLink"
		/>

		<LinkEditModal
			v-if="editingLink"
			v-model="showEditModal"
			:link="editingLink"
			@updated="emit('linkUpdated', $event)"
			@busy-change="handleModalBusy(editingLink.id, $event)"
		/>

		<LinkDeleteModal
			v-if="deletingLink"
			v-model="showDeleteModal"
			:link="deletingLink"
			@deleted="emit('linkDeleted', $event)"
			@busy-change="handleModalBusy(deletingLink.id, $event)"
		/>
	</div>
</template>

<script lang="ts" setup>
import { ref } from "vue";
import type { EditableLink, UpdatedLinkPayload } from "./LinkEditModal.vue";

const props = withDefaults(
	defineProps<{
		links: EditableLink[];
		showAnalytics?: boolean;
		manageable?: boolean;
		togglingId?: string | null;
		loading?: boolean;
		skeletonCount?: number;
		/** Show each card's public-feed switch (the owner's own links only). */
		canChangeVisibility?: boolean;
		/** Links whose visibility change is being saved. */
		visibilityBusyIds?: ReadonlySet<string>;
		/** Links with any mutation currently in flight. */
		mutatingIds?: ReadonlySet<string>;
	}>(),
	{
		showAnalytics: false,
		manageable: false,
		togglingId: null,
		loading: false,
		skeletonCount: 6,
		canChangeVisibility: false,
		visibilityBusyIds: undefined,
		mutatingIds: undefined,
	},
);

const emit = defineEmits<{
	changeVisibility: [request: { id: string; isPublic: boolean }];
	linkUpdated: [link: UpdatedLinkPayload];
	linkDeleted: [id: string];
	toggleActive: [link: EditableLink];
	modalBusyChange: [id: string | null];
}>();

const showAnalyticsModal = ref(false);
const selectedLink = ref<{ id: string; shortUrl: string } | null>(null);
const showEditModal = ref(false);
const editingLink = ref<EditableLink | null>(null);
const showDeleteModal = ref(false);
const deletingLink = ref<EditableLink | null>(null);
const modalBusyId = ref<string | null>(null);

function isLinkBusy(id: string): boolean {
	return (
		props.togglingId === id ||
		modalBusyId.value === id ||
		(props.visibilityBusyIds?.has(id) ?? false) ||
		(props.mutatingIds?.has(id) ?? false)
	);
}

function handleModalBusy(id: string, busy: boolean) {
	modalBusyId.value = busy ? id : null;
	emit("modalBusyChange", modalBusyId.value);
}

function handleViewAnalytics(link: { id: string; shortUrl: string }) {
	selectedLink.value = link;
	showAnalyticsModal.value = true;
}

function handleEdit(link: EditableLink) {
	if (isLinkBusy(link.id)) return;
	editingLink.value = link;
	showEditModal.value = true;
}

function handleDelete(link: EditableLink) {
	if (isLinkBusy(link.id)) return;
	deletingLink.value = link;
	showDeleteModal.value = true;
}
</script>
