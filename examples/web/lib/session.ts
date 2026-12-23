// The demo's sign-in: the user ID the API returned, kept in localStorage and sent as a bearer
// token. A real app would use a session cookie; the analytics calls are the same.

const KEY = "example:user_id";

export function signedInUser(): string | null {
  return typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
}

export function signIn(userId: string): void {
  localStorage.setItem(KEY, userId);
}

export function signOut(): void {
  localStorage.removeItem(KEY);
}

/** fetch for /api/*, with the signed-in user. */
export function api(path: string, init: RequestInit = {}): Promise<Response> {
  const user = signedInUser();
  return fetch(path, {
    ...init,
    headers: { ...(user ? { Authorization: `Bearer ${user}` } : {}), ...init.headers },
  });
}
