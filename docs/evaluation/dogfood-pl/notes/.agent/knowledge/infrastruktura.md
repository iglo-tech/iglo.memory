# Infrastruktura

- serwer główny: Hetzner CX32, Falkenstein, Ubuntu 24.04, hostname `kompas`
- Coolify v4 na `kompas`, panel pod coolify.lumo.dev, dostęp tylko przez Tailscale
- drugi serwer: Hetzner CAX11 (ARM) `latarnia` — monitoring (Uptime Kuma, Grafana)
- DNS: Cloudflare dla wszystkich domen; rejestrator OVH dla .pl
- backupy: restic → Backblaze B2, codziennie 2:30, retencja 7 daily / 4 weekly / 6 monthly
- sekrety: 1Password, vault "Infra"; w CI przez `op` CLI i service account
- maile: Fastmail, aliasy per serwis
- SSH: tylko klucze ed25519, root login wyłączony, fail2ban
- Postgres dla małych projektów na `kompas` w Dockerze, wersja 16
- monitoring certów: Uptime Kuma sprawdza wygasanie TLS co 12 h
- koszt infra ~38 EUR/mies. (bez Vercela)

## Incydenty
- 2026-08-14: `kompas` pełny dysk (logi Dockera), naprawione log rotation `max-size=10m`
- 2026-10-02: Coolify update zepsuł Traefika, rollback do v4.0.0-beta.360
