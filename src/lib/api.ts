import axios from 'axios';
import * as SecureStore from 'expo-secure-store';
import { useAuthStore } from '../stores/authStore';

const api = axios.create({
  baseURL: process.env.EXPO_PUBLIC_API_URL,
  headers: { Accept: 'application/json' },
  // Sin esto, axios no tiene límite de tiempo (default 0 = infinito) — una
  // request colgada (DNS/red que nunca responde en vez de fallar rápido) se
  // queda pendiente para siempre. Esto es grave en `app/_layout.tsx`: con un
  // token ya guardado en SecureStore, `bootstrap()` espera `authService.getMe()`
  // antes de poner `authReady = true`, y la pantalla de splash solo se oculta
  // cuando `fontsLoaded && authReady` — una request colgada ahí deja la app
  // pegada en el splash para siempre, sin ningún crash que lo explique.
  // 15s, mismo valor ya usado ad hoc en `DebugScreen.tsx` (`/health`) como
  // workaround puntual por este mismo gap en el cliente central.
  timeout: 15000,
});

api.interceptors.request.use(async (config) => {
  const token = await SecureStore.getItemAsync('auth_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  async (error) => {
    if (error.response?.status === 401) {
      await useAuthStore.getState().clearAuth();
    }
    return Promise.reject(error);
  },
);

export default api;
