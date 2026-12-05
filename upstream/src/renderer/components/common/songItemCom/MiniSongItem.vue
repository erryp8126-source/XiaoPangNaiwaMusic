<template>
  <base-song-item
    :item="item"
    :selectable="selectable"
    :selected="selected"
    :can-remove="canRemove"
    :is-next="isNext"
    :index="index"
    @play="(...args) => $emit('play', ...args)"
    @select="(...args) => $emit('select', ...args)"
    @remove-song="(...args) => $emit('remove-song', ...args)"
    class="mini-song-item"
    ref="baseItem"
  >
    <!-- 选择框插槽 -->
    <template #select>
      <div v-if="baseItem && selectable" class="song-item-select" @click.stop="onToggleSelect">
        <n-checkbox :checked="selected" />
      </div>
    </template>

    <!-- 图片插槽 -->
    <template #image>
      <n-image
        v-if="item.picUrl || item.source === 'external'"
        :fallback-src="coverPlaceholder"
        :src="item.picUrl ? getImgUrl(item.picUrl, '100y100') : coverPlaceholder"
        class="song-item-img"
        preview-disabled
        :img-props="resolveCoverImgProps(item.picUrl)"
        @load="onImageLoad"
      />
    </template>

    <!-- 内容插槽 -->
    <template #content>
      <div class="song-item-content">
        <div class="song-item-content-title flex items-center gap-1.5 min-w-0">
          <n-ellipsis class="text-ellipsis" line-clamp="1" :class="{ 'text-primary font-bold': isPlaying }">
            {{ item.name }}
          </n-ellipsis>
          <track-origin-tag :song="item" :show-online="showOrigin || isOffline" />
        </div>
        <div class="song-item-content-name">
          <n-ellipsis class="text-ellipsis" line-clamp="1">
            <template v-for="(artist, index) in artists" :key="index">
              <span
                class="cursor-pointer hover:text-primary"
                @click.stop="onArtistClick(artist.id)"
                >{{ artist.name }}</span
              >
              <span v-if="index < artists.length - 1"> / </span>
            </template>
          </n-ellipsis>
        </div>
      </div>
    </template>

    <!-- 操作插槽 -->
    <template #operating>
      <div class="song-item-operating">
        <div v-if="favorite" class="song-item-operating-like">
          <i
            class="iconfont icon-likefill"
            :class="{ 'like-active': isFavorite }"
            @click.stop="onToggleFavorite"
          ></i>
        </div>
        <div
          class="song-item-operating-play animate__animated"
          :class="{ 'is-playing-btn': isPlaying, animate__flipInY: playLoading }"
          @click.stop="onPlayMusic"
        >
          <i v-if="isPlaying && play" class="ri-pause-fill text-sm"></i>
          <i v-else class="ri-play-fill text-sm ml-0.5"></i>
        </div>
      </div>
    </template>
  </base-song-item>
</template>

<script lang="ts" setup>
import coverPlaceholder from '@/assets/playlist-cover-light.jpg';
import { NCheckbox, NEllipsis, NImage } from 'naive-ui';
import { computed, ref } from 'vue';

import TrackOriginTag from '@/components/common/TrackOriginTag.vue';
import { usePlayerStore } from '@/store';
import type { SongResult } from '@/types/music';
import { getImgUrl, resolveCoverImgProps } from '@/utils';

import BaseSongItem from './BaseSongItem.vue';

const playerStore = usePlayerStore();

const props = withDefaults(
  defineProps<{
    item: SongResult;
    favorite?: boolean;
    selectable?: boolean;
    selected?: boolean;
    canRemove?: boolean;
    isNext?: boolean;
    index?: number;
    showOrigin?: boolean;
  }>(),
  {
    favorite: true,
    selectable: false,
    selected: false,
    canRemove: false,
    isNext: false,
    index: undefined,
    showOrigin: false
  }
);

const emit = defineEmits(['play', 'select', 'remove-song']);
const baseItem = ref<InstanceType<typeof BaseSongItem>>();

// 从基础组件获取响应式状态
const play = computed(() => playerStore.isPlay);
const isPlaying = computed(() => baseItem.value?.isPlaying || false);
const playLoading = computed(() => baseItem.value?.playLoading || false);
const isFavorite = computed(() => baseItem.value?.isFavorite || false);
const isOffline = computed(() => baseItem.value?.isOffline || false);
const artists = computed(() => baseItem.value?.artists || []);

// 包装方法，避免直接访问可能为undefined的ref
const onToggleSelect = () => {
  baseItem.value?.toggleSelect();
  emit('select', props.item.id, !props.selected);
};
const onImageLoad = (event: Event) => baseItem.value?.imageLoad(event);
const onArtistClick = (id: number) => baseItem.value?.handleArtistClick(id);
const onToggleFavorite = (event: Event) => {
  baseItem.value?.toggleFavorite(event);
};
const onPlayMusic = () => {
  emit('play', props.item);
  baseItem.value?.playMusicEvent(props.item);
};
</script>

<style lang="scss" scoped>
.mini-song-item {
  padding: 0.5rem; /* p-2 */
  border-radius: 0.75rem; /* rounded-xl */

  &:hover {
    background-color: rgb(249 250 251); /* bg-gray-50 */
  }

  .song-item-img {
    width: 2.5rem; /* w-10 */
    height: 2.5rem; /* h-10 */
    margin-right: 0.5rem; /* mr-2 */
    border-radius: 0.75rem; /* rounded-xl */
  }

  .song-item-content {
    flex: 1;
    min-width: 0;

    &-title {
      font-size: 0.875rem; /* text-sm */
      line-height: 1.25rem;
      color: rgb(17 24 39); /* text-gray-900 */
    }

    &-name {
      font-size: 0.75rem; /* text-xs */
      line-height: 1rem;
      color: rgb(107 114 128); /* text-gray-500 */
    }
  }

  .song-item-operating {
    display: flex;
    align-items: center;
    border-radius: 9999px; /* rounded-full */
    margin-left: 1rem; /* ml-4 */
    padding-left: 0.5rem; /* pl-2 */
    border-width: 1px;
    border-color: rgb(229 231 235); /* border-gray-200 */
    background-color: #fff; /* bg-light fallback */

    .iconfont {
      font-size: 1rem; /* text-base */
    }

    &-like {
      margin-right: 0.25rem; /* mr-1 */
      margin-left: 0.25rem; /* ml-1 */
      cursor: pointer;

      .icon-likefill {
        font-size: 1rem;
        transition-property: color;
        transition-duration: 0.15s;
        color: rgb(107 114 128); /* text-gray-500 */

        &:hover {
          color: rgb(239 68 68); /* hover:text-red-500 */
        }
      }

      .like-active {
        color: rgb(239 68 68) !important; /* text-red-500 */
      }
    }

    &-play {
      cursor: pointer;
      border-radius: 9999px;
      width: 2rem;
      height: 2rem;
      display: flex;
      justify-content: center;
      align-items: center;
      transition: all 0.15s ease;
      background-color: #eef5fa;
      color: #475569;

      &:hover,
      &.is-playing-btn {
        background: linear-gradient(135deg, #ffd147 0%, #eb8f00 100%);
        color: #ffffff;
        box-shadow: 0 3px 10px rgba(232, 146, 0, 0.3);
      }
    }
  }
}

/* dark mode */
.dark .mini-song-item {
  &:hover {
    background-color: rgb(31 41 55); /* dark:bg-gray-800 */
  }

  .song-item-content {
    &-title {
      color: white;
    }

    &-name {
      color: rgb(156 163 175); /* dark:text-gray-400 */
    }
  }

  .song-item-operating {
    border-color: rgb(55 65 81); /* dark:border-gray-700 */
    background-color: black; /* dark:bg-black */

    &-like .icon-likefill {
      color: rgb(156 163 175); /* dark:text-gray-400 */
    }

    &-play {
      border-color: rgb(55 65 81); /* dark:border-gray-700 */
      color: white; /* dark:text-white */
    }
  }
}
</style>
