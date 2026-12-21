import { client } from "./client";

export type AuthProviders = {
  password: boolean;
  github: boolean;
  google: boolean;
};

/**
 * 查询后端已启用的登录方式
 */
export async function getAuthProviders(): Promise<AuthProviders> {
  try {
    const res = await client.auth.providers.$get();
    if (!res.ok) {
      return { password: true, github: false, google: false };
    }
    const body = (await res.json()) as {
      success?: boolean;
      data?: Partial<AuthProviders>;
    };
    if (!body?.success || !body.data) {
      return { password: true, github: false, google: false };
    }
    return {
      password: body.data.password !== false,
      github: body.data.github === true,
      google: body.data.google === true,
    };
  } catch {
    return { password: true, github: false, google: false };
  }
}

/**
 * 登录
 */
export async function login(password: string): Promise<boolean> {
  const res = await client.auth.login.$post({
    json: { password },
  });

  if (!res.ok) {
    return false;
  }

  const data = await res.json();
  return data.success;
}

/**
 * 登出
 */
export async function logout(): Promise<boolean> {
  const res = await client.auth.logout.$post();

  if (!res.ok) {
    return false;
  }

  const data = await res.json();
  return data.success;
}
