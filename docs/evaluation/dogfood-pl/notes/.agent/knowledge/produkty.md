# Produkty

## lumo.dev
- strona firmowa + blog, Astro 5, statyczny build
- deploy lumo.dev: Coolify na Hetznerze (CX32), push do `main` → webhook → build w Dockerze → Traefik; rollback przez poprzedni obraz w Coolify
- domena w Cloudflare, proxy włączone, cache HTML 10 min
- formularz kontaktowy → Formspark, powiadomienia na Slacka #leady
- analytics: Plausible self-hosted (stats.lumo.dev)

## lumo.notes
- CLI do notatek w Markdown, Rust, binarki na GitHub Releases
- release: tag `v*` → GitHub Actions → cross build (linux x64/arm64, macOS) → podpis minisign
- licencja MIT (decyzja z 2026-09, patrz decyzje.md)
- telemetria: brak, świadomie
- ~1.2k gwiazdek na GitHubie (listopad 2026)

## Paragon
- SaaS do faktur dla freelancerów, Next.js + Postgres
- hosting: Vercel (frontend) + Neon (baza), region Frankfurt
- deploy Paragonu: preview na każdy PR, produkcja po merge do `main`, migracje Drizzle odpalane ręcznie przed deployem
- cennik: 19 zł/mies. solo, 49 zł/mies. biuro
- KSeF integracja w toku, termin styczeń 2027

## kursy.lumo.dev
- platforma kursowa, Ghost + Stripe
- kurs "Rust dla webdeveloperów", 8 modułów, nagrany 5/8
- backup Ghosta: cron 3:00, mysqldump do Backblaze B2

## Szafa (side project)
- appka do katalogowania ubrań, Flutter
- zawieszona od 2026-06, brak czasu
