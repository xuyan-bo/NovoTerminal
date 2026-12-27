<template>
  <el-dialog
    v-model="visible"
    :title="title"
    width="400px"
    :close-on-click-modal="false"
    :show-close="true"
    append-to-body
    class="close-prompt-dialog"
    @closed="onCloseFinished"
  >
    <el-radio-group v-model="choice" class="close-opts">
      <el-radio value="minimize" class="close-opt">{{ $t('closePrompt.minimize') }}</el-radio>
      <el-radio value="quit" class="close-opt">{{ $t('closePrompt.quit') }}</el-radio>
    </el-radio-group>
    <div class="close-remember">
      <el-checkbox v-model="remember">{{ $t('closePrompt.remember') }}</el-checkbox>
    </div>
    <template #footer>
      <div class="dialog-footer">
        <el-button type="primary" @click="confirm">{{ $t('msg.confirm') }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script>
import { api, unwrap, connectionErrorMessage } from '@/src/store';

export default {
  name: 'ClosePromptDialog',
  data() {
    return {
      visible: false,
      choice: 'minimize',
      remember: false,
    };
  },
  computed: {
    title() {
      return this.$t('closePrompt.title');
    },
  },
  created() {
    this._pending = null;
    this._resolving = false;
    this._disposed = false;
  },
  mounted() {
    this._off = api.onClosePrompt && api.onClosePrompt(() => {
      if (this.visible || this._pending || this._resolving) return;
      this.choice = 'minimize';
      this.remember = false;
      this.visible = true;
    });
  },
  beforeUnmount() {
    this._disposed = true;
    if (this._off) this._off();
  },
  methods: {
    confirm() {
      if (this._pending || this._resolving) return;
      // store the intent but delay IPC until the dialog close animation has fully
      // finished (@closed). Otherwise win.hide() interrupts the fade-out and the
      // half-closed dialog flashes on the next tray show.
      this._pending = { action: this.choice === 'quit' ? 'quit' : 'minimize', remember: this.remember };
      this.visible = false;
    },
    async onCloseFinished() {
      // fires after both Confirm AND the user clicking the X (cancel) — respect it
      const p = this._pending;
      this._pending = null;
      if (!p || !api.resolveClose) return;
      this._resolving = true;
      try {
        unwrap(await api.resolveClose(p.action, p.remember));
      } catch (error) {
        if (!this._disposed) this.$message.error(connectionErrorMessage(error));
      } finally {
        this._resolving = false;
      }
    },
  },
};
</script>

<style scoped>
.close-opts {
  display: flex;
  width: 100%;
  margin-bottom: 14px;
}
.close-opt {
  flex: 1;
  margin: 0;
}
.close-opt + .close-opt {
  margin-left: 8px;
}
.close-remember {
  margin-left: 2px;
}
</style>
