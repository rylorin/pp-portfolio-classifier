/**
 * RateLimiter — Limite le nombre d'appels par unité de temps par provider.
 *
 * Utilise un "sliding window" : on garde l'horodatage des N derniers appels
 * et on attend que le nombre d'appels dans la fenêtre glissante soit inférieur
 * au maximum autorisé avant de procéder.
 *
 * Exemple de configuration :
 *   maxCalls: 5, windowMs: 60000  → max 5 appels par minute
 */
export class RateLimiter {
  private callTimes: Map<string, number[]> = new Map();

  constructor(
    private maxCalls: number,
    private windowMs: number,
  ) {}

  /**
   * Attend jusqu'à ce qu'un slot soit disponible pour le provider donné.
   * Retourne dès qu'un appel est autorisé.
   */
  async acquire(providerName: string): Promise<void> {
    while (true) {
      const now = Date.now();
      const times = this.callTimes.get(providerName) || [];

      // Garder uniquement les appels dans la fenêtre glissante
      const validTimes = times.filter((t) => now - t < this.windowMs);

      if (validTimes.length < this.maxCalls) {
        // Slot disponible : enregistrer l'appel et continuer
        validTimes.push(now);
        this.callTimes.set(providerName, validTimes);
        return;
      }

      // Calculer le délai avant que le plus ancien appel sorte de la fenêtre
      const oldestTime = validTimes[0];
      const waitMs = oldestTime + this.windowMs - now + 10; // +10ms de marge

      await new Promise((resolve) => setTimeout(resolve, Math.max(waitMs, 10)));
    }
  }

  /**
   * Retourne le nombre d'appels restants dans la fenêtre actuelle pour un provider.
   */
  getRemainingCalls(providerName: string): number {
    const now = Date.now();
    const times = this.callTimes.get(providerName) || [];
    const validTimes = times.filter((t) => now - t < this.windowMs);
    return Math.max(0, this.maxCalls - validTimes.length);
  }

  /**
   * Réinitialise le compteur pour un provider (utile en cas de réinitialisation manuelle).
   */
  reset(providerName: string): void {
    this.callTimes.delete(providerName);
  }
}
