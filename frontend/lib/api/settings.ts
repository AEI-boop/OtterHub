import {
  GeneralSettings,
  WallpaperConfigs,
  AiSettingsView,
  AiSettingsUpdate,
} from "@shared/types";

import { client } from "./client";
import { unwrap } from "./config";

export function createSettingsApi<T>(key: string) {
  const api = (client.settings as any)[key];

  return {
    get(): Promise<T> {
      return unwrap<T>(api.$get());
    },

    update(data: T): Promise<T> {
      return unwrap<T>(
        api.$post({
          json: data,
        })
      );
    },
  };
}

export const generalSettingsApi = createSettingsApi<GeneralSettings>("general");

export const wallpaperConfigsApi =
  createSettingsApi<WallpaperConfigs>("wallpaper");

export const aiSettingsApi = {
  get(): Promise<AiSettingsView> {
    return unwrap<AiSettingsView>((client.settings as any).ai.$get());
  },

  update(data: AiSettingsUpdate): Promise<AiSettingsView> {
    return unwrap<AiSettingsView>(
      (client.settings as any).ai.$post({ json: data })
    );
  },

  test(data?: AiSettingsUpdate): Promise<{ ok: boolean; message?: string }> {
    return unwrap((client.settings as any).ai.test.$post({ json: data ?? {} }));
  },
};
