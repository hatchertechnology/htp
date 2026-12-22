<script setup lang="ts">
import { safeReturnPath } from '#shared/utils/return-path'

const { ready, signIn } = useAuth()
const route = useRoute()
const busy = ref(false)
const error = ref('')

async function submit() {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    // A validated return path only; anything else goes to the overview.
    await signIn(safeReturnPath(route.query.redirect) ?? '/')
  } catch {
    error.value = 'Could not reach the sign-in service. Check your connection and try again.'
    busy.value = false
  }
}
</script>

<template>
  <form class="auth-form" @submit.prevent="submit">
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <UButton block type="submit" size="lg" :loading="busy" :disabled="!ready">Sign in</UButton>
    <p class="auth-provider"><UIcon name="i-lucide-lock-keyhole" />Accounts are by invitation. You sign in at id.hatchtech.dev.</p>
  </form>
</template>
