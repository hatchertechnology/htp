<script setup lang="ts">
import { SIGN_IN_PATH } from '#shared/utils/public-routes'

useHead({ title: 'Hatch · Signing in', meta: [{ name: 'robots', content: 'noindex, nofollow' }] })
definePageMeta({ layout: 'public' })
const { $identity } = useNuxtApp()
const error = ref('')

onMounted(async () => {
  try {
    // The return path comes back from the sign-in state, already validated.
    await navigateTo(await $identity.completeSignIn(), { replace: true })
  } catch {
    error.value = 'Sign-in could not be completed. Start again from the sign-in page.'
  }
})
</script>

<template>
  <section class="sign-in-panel surface" aria-labelledby="callback-heading">
    <h1 id="callback-heading">{{ error ? 'Sign-in did not finish' : 'Signing you in…' }}</h1>
    <template v-if="error">
      <p class="form-error" role="alert">{{ error }}</p>
      <p class="sign-in-lede"><NuxtLink :to="SIGN_IN_PATH">Back to sign in</NuxtLink></p>
    </template>
    <p v-else class="sign-in-lede" role="status">One moment while your session is confirmed.</p>
  </section>
</template>
