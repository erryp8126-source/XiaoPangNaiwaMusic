<template>
  <Teleport to="body">
    <Transition name="disclaimer-modal">
      <div
        v-if="showDisclaimer"
        class="disclaimer-backdrop fixed inset-0 z-[999999] flex items-center justify-center bg-black/60 backdrop-blur-md"
      >
        <div
          class="disclaimer-card w-full max-w-md flex flex-col overflow-hidden bg-white dark:bg-gray-900 rounded-3xl shadow-2xl"
        >
          <div
            class="disclaimer-bar h-2 shrink-0 bg-gradient-to-r from-amber-400 via-orange-500 to-red-500"
          ></div>
          <h2
            class="disclaimer-title shrink-0 text-2xl font-bold text-center text-gray-900 dark:text-white px-6 mt-6 mb-1"
          >
            {{ t('comp.disclaimer.title') }}
          </h2>

          <div
            class="disclaimer-body flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-6 py-4"
          >
            <div class="space-y-4 text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
              <div
                class="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
              >
                <div class="flex items-start gap-3">
                  <i class="ri-alert-line text-amber-500 text-xl flex-shrink-0 mt-0.5"></i>
                  <p class="min-w-0 break-words text-amber-700 dark:text-amber-300">
                    {{ t('comp.disclaimer.warning') }}
                  </p>
                </div>
              </div>

              <div class="space-y-3">
                <div class="flex items-start gap-3">
                  <div
                    class="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center flex-shrink-0 mt-0.5"
                  >
                    <i class="ri-book-2-line text-blue-500 text-sm"></i>
                  </div>
                  <p class="min-w-0 break-words">{{ t('comp.disclaimer.item1') }}</p>
                </div>

                <div class="flex items-start gap-3">
                  <div
                    class="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center flex-shrink-0 mt-0.5"
                  >
                    <i class="ri-time-line text-amber-500 text-sm"></i>
                  </div>
                  <p class="min-w-0 break-words">{{ t('comp.disclaimer.item2') }}</p>
                </div>

                <div class="flex items-start gap-3">
                  <div
                    class="w-6 h-6 rounded-full bg-sky-100 dark:bg-sky-900/30 flex items-center justify-center flex-shrink-0 mt-0.5"
                  >
                    <i class="ri-shield-check-line text-sky-500 text-sm"></i>
                  </div>
                  <p class="min-w-0 break-words">{{ t('comp.disclaimer.item3') }}</p>
                </div>
              </div>

              <p
                v-if="disagreeHint"
                class="min-w-0 break-words text-xs text-center text-amber-600 dark:text-amber-400 pt-1"
              >
                {{ disagreeHint }}
              </p>
            </div>
          </div>

          <div
            class="disclaimer-actions shrink-0 px-6 pt-3 pb-6 flex flex-col gap-2.5 border-t border-gray-100 dark:border-gray-800"
          >
            <button
              type="button"
              @click="handleAgree"
              class="disclaimer-btn disclaimer-btn-primary w-full px-4 py-3 rounded-full text-base font-bold leading-snug text-white bg-gradient-to-r from-amber-400 to-orange-500 active:scale-[0.98] transition-transform duration-200 shadow-lg shadow-amber-500/30 flex items-center justify-center"
            >
              <span class="flex items-center justify-center gap-2">
                <i class="ri-check-line text-lg flex-shrink-0"></i>
                <span>{{ t('comp.disclaimer.agree') }}</span>
              </span>
            </button>

            <button
              type="button"
              @click="handleDisagree"
              class="disclaimer-btn disclaimer-btn-secondary w-full px-4 py-2.5 rounded-2xl text-sm font-medium leading-snug text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 transition-colors flex items-center justify-center"
            >
              {{ t('comp.disclaimer.disagree') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

import { isElectron, isLyricWindow } from '@/utils';

const { t } = useI18n();

const DISCLAIMER_AGREED_KEY = 'disclaimer_agreed_timestamp';

const showDisclaimer = ref(false);
const disagreeHint = ref('');

const shouldShowDisclaimer = () => {
  try {
    return !localStorage.getItem(DISCLAIMER_AGREED_KEY);
  } catch {
    return true;
  }
};

const handleAgree = () => {
  try {
    localStorage.setItem(DISCLAIMER_AGREED_KEY, Date.now().toString());
  } catch {
    // ignore storage errors
  }
  disagreeHint.value = '';
  showDisclaimer.value = false;
  window.dispatchEvent(new CustomEvent('xiaopang-disclaimer-agreed'));
};

const handleDisagree = () => {
  if (isElectron) {
    window.api?.quitApp?.();
    return;
  }
  if (typeof window.AlgerAndroid?.exitApp === 'function') {
    window.AlgerAndroid.exitApp();
    return;
  }
  // iOS / Safari PWA：无法由脚本强退应用，保留弹窗并提示用户手动关闭
  try {
    window.AlgerAndroid?.showToast?.('需同意《使用须知》后方可使用，请直接上滑关闭应用');
  } catch {
    // ignore
  }
  disagreeHint.value = '需同意《使用须知》后方可使用，如需退出请直接关闭应用。';
  try {
    window.close();
  } catch {
    // ignore
  }
};

onMounted(() => {
  if (isLyricWindow.value) return;

  if (shouldShowDisclaimer()) {
    showDisclaimer.value = true;
  }
});
</script>

<style scoped>
.disclaimer-backdrop {
  box-sizing: border-box;
  padding-top: calc(max(var(--safe-area-inset-top, 0px), env(safe-area-inset-top, 0px)) + 12px);
  padding-bottom: calc(
    max(var(--safe-area-inset-bottom, 0px), env(safe-area-inset-bottom, 0px)) + 12px
  );
  padding-left: calc(max(var(--safe-area-inset-left, 0px), env(safe-area-inset-left, 0px)) + 16px);
  padding-right: calc(
    max(var(--safe-area-inset-right, 0px), env(safe-area-inset-right, 0px)) + 16px
  );
}

.disclaimer-card {
  box-sizing: border-box;
  max-height: 100%;
}

.disclaimer-body {
  -webkit-overflow-scrolling: touch;
}

.disclaimer-btn {
  min-height: 46px;
}

@media (max-width: 380px) {
  .disclaimer-backdrop {
    padding-left: calc(
      max(var(--safe-area-inset-left, 0px), env(safe-area-inset-left, 0px)) + 12px
    );
    padding-right: calc(
      max(var(--safe-area-inset-right, 0px), env(safe-area-inset-right, 0px)) + 12px
    );
  }

  .disclaimer-title {
    margin-top: 1.125rem;
    padding-left: 1.25rem;
    padding-right: 1.25rem;
    font-size: 1.25rem;
    line-height: 1.75rem;
  }

  .disclaimer-body {
    padding: 0.75rem 1.25rem;
  }

  .disclaimer-actions {
    padding: 0.75rem 1.25rem 1rem;
    gap: 0.5rem;
  }
}

@media (max-height: 500px) {
  .disclaimer-backdrop {
    padding-top: calc(max(var(--safe-area-inset-top, 0px), env(safe-area-inset-top, 0px)) + 6px);
    padding-bottom: calc(
      max(var(--safe-area-inset-bottom, 0px), env(safe-area-inset-bottom, 0px)) + 6px
    );
  }

  .disclaimer-card {
    border-radius: 20px;
  }

  .disclaimer-bar {
    height: 6px;
  }

  .disclaimer-title {
    margin-top: 10px;
    margin-bottom: 2px;
    padding-left: 1.25rem;
    padding-right: 1.25rem;
    font-size: 1.125rem;
    line-height: 1.5rem;
  }

  .disclaimer-body {
    padding: 8px 20px;
  }

  .disclaimer-actions {
    padding: 8px 20px 10px;
    gap: 8px;
  }
}

@media (max-height: 500px) and (min-width: 480px) {
  .disclaimer-card {
    max-width: 34rem;
  }

  .disclaimer-actions {
    flex-direction: row-reverse;
    align-items: stretch;
  }

  .disclaimer-btn-primary {
    flex: 1.25 1 0%;
    width: auto;
    font-size: 0.9375rem;
  }

  .disclaimer-btn-secondary {
    flex: 0.9 1 0%;
    width: auto;
  }
}

.disclaimer-modal-enter-active,
.disclaimer-modal-leave-active {
  transition: opacity 0.25s ease;
}

.disclaimer-modal-enter-from,
.disclaimer-modal-leave-to {
  opacity: 0;
}
</style>
