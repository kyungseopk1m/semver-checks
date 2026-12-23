import { ref, computed, defineComponent, h } from 'vue';
export default defineComponent({ setup() {
  const count = ref(1);
  const twice = computed(() => count.value * 2);
  return () => h('span', String(twice.value));
} });
