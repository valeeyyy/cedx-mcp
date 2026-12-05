# cedx-mcp

Server MCP **`cis`** untuk portal mahasiswa CEdX Universitas Ciputra (`https://student.ciputra.ac.id`).
Lewat Claude Code Anda bisa melihat transkrip, jadwal, dan status booking ruang, serta mengajukan booking ruang library, logbook Student Assistant, dan mengisi survey.

Server berjalan langsung dari `src/index.ts` dengan Node ≥ 22.18 (type stripping bawaan Node, tanpa build).

## Instalasi satu baris

Dari folder proyek:

```bash
./install.sh
```

`install.sh` akan:

1. Membuat `.env` dari `.env.example` dan menanyakan username + password (mode file 600). `.env` yang sudah ada **tidak ditimpa**.
2. Menginstall dependency memakai Node lokal ≥ 22.18, atau Docker `node:24` bila Node tidak ada.
3. Login sekali untuk memeriksa kredensial dan menyimpan session.
4. Mendaftarkan server sebagai `cis` dengan `claude mcp add --scope user`.

Aman dijalankan ulang. Pendaftaran manual:

```bash
claude mcp add cis --scope user -- node /path/ke/cedx-mcp/src/index.ts
```

## Konfigurasi (`.env`)

| Key | Arti |
| --- | --- |
| `CIS_USERNAME` | Username, email mahasiswa, atau NIM. Boleh kosong jika memakai `pnpm signin`. |
| `CIS_PASSWORD` | Password CEdX. Boleh kosong jika memakai `pnpm signin`. |
| `CIS_AUTO_APPROVE_BOOKINGS` | `true` = `cis_book_room` mengirim tanpa dialog konfirmasi. Default `false`. |
| `CIS_AUTO_APPROVE_LOGBOOK` | `true` = `cis_logbook_submit` mengirim tanpa dialog konfirmasi. Default `false`. |
| `CIS_AUTO_APPROVE_SURVEY` | `true` = `cis_survey_fill` mengirim tanpa dialog konfirmasi. Default `false`. |
| `CIS_SITE_URL` | Default `https://student.ciputra.ac.id`. Host lain ditolak. |
| `CIS_CONFIG_DIR` | Folder session. Default `~/.config/cis-mcp`. |
| `CIS_DOWNLOAD_DIR` | Dicadangkan (belum dipakai di v0.1). |
| `CIS_BROWSER_APP` | Browser untuk fallback osascript. Default `Google Chrome`. |

- Environment variable asli mengalahkan nilai di `.env`.
- `.env` dibaca ulang setiap kali tool dipanggil, jadi perubahan langsung berlaku tanpa restart.

## Script

```bash
pnpm install
```

```bash
pnpm signin
```

`pnpm signin` (`src/cli/login.ts`) login memakai `.env`, atau meminta input bila kredensial kosong (password tidak ditampilkan).

```bash
pnpm signout
```

`pnpm signout` (`src/cli/logout.ts`) menghapus session tersimpan. `pnpm test` dan `pnpm typecheck` untuk pengembangan.

## Daftar tool

| Tool | Fungsi |
| --- | --- |
| `cis_login` | Login dan simpan session. Tanpa argumen memakai `.env` (disarankan, agar password tidak lewat percakapan). |
| `cis_status` | Status login dan nama mahasiswa. |
| `cis_get_transcript` | Transkrip (kode, nama, periode, SKS, nilai, mutu) + IPK kumulatif hitungan sendiri + ringkasan portal. |
| `cis_get_schedule` | Jadwal minggu ini pada periode aktif. |
| `cis_list_library_rooms` | Ruang library A225 (Collaboration/Study) dan kapasitasnya. `all: true` untuk semua ruang meeting. |
| `cis_room_schedule` | Slot 50 menit satu ruang pada satu tanggal: kosong, disetujui, menunggu approval, atau dipakai kelas. |
| `cis_my_bookings` | Booking milik sendiri + status approval (default 20 terbaru). |
| `cis_book_room` | Ajukan booking (workflow approval). Argumen: `room`, `date`, `slotStart`, `slotEnd` (mis. `10:00`–`10:50`), `need`, `participant`, `purpose`, `role`, `equipment`. Konfirmasi macOS kecuali auto-approve. Ada `dryRun`. |
| `cis_logbook_classes` | Kelas logbook Student Assistant, opsi media, daftar mahasiswa, dan sisa pertemuan. |
| `cis_logbook_history` | Riwayat logbook + status approval. |
| `cis_logbook_submit` | Upload lampiran, tandai mahasiswa hadir (kecuali `absentStudents`), kirim, lalu cek di riwayat. Argumen: `class`, `activity`, `attachmentPath`, `date`, `media`. Konfirmasi macOS kecuali auto-approve. Ada `dryRun`. Wajib login tersimpan. |
| `cis_survey_list` | Survey aktif yang belum diisi serta yang sudah selesai/kedaluwarsa. |
| `cis_survey_get` | Pertanyaan section survey yang sedang aktif. |
| `cis_survey_fill` | Mengisi survey per section dengan jawaban paling positif; pertanyaan tanpa jawaban jelas harus diisi lewat `answers` / `defaultText`. Konfirmasi macOS kecuali auto-approve. Ada `dryRun`. |

**Cara IPK dihitung:** Σ(SKS × bobot nilai) / Σ SKS. Bobot diambil dari legenda di halaman transkrip (A=4.00 … E=0.00). Nilai `T` dan baris tanpa nilai tidak dihitung. Mata kuliah yang diulang dihitung sekali, memakai nilai periode terbaru. Angka portal ("Completed Cum. GPA") ikut dikembalikan sebagai pembanding.

**Aturan booking mahasiswa** (dibaca dari portal): maksimal 2 slot per booking, hanya hari ini atau besok, tidak bisa waktu lampau, jumlah orang tidak melebihi kapasitas, dan slot yang bentrok (disetujui, masih menunggu approval, atau jadwal kelas) ditolak sebelum dikirim. Token `stc` diambil ulang tepat sebelum kirim, karena token lama ditolak portal ("Invalid access").

**Aturan logbook** (dari halaman portal): hanya hari kerja, tidak boleh tanggal depan, maksimal 2 hari setelah kegiatan, lampiran maks 2 MB.

## Multi-akun

Semua tool menerima parameter opsional `account`, dicocokkan (tidak peka huruf besar, sebagian nama boleh) dengan nama yang login.

Urutan pemilihan sesi:

1. Session tersimpan / login `.env`, bila `account` kosong atau cocok dengan namanya.
2. Fallback macOS: tab `CIS_BROWSER_APP` yang membuka `student.ciputra.ac.id`, dipilih berdasarkan nama yang login di tab tersebut. Tanpa `account`, dipakai tab CEdX pertama.

Fallback tab menjalankan `jQuery.ajax` sinkron same-origin di halaman itu lewat `osascript`, jadi cookie dan token ditangani oleh halaman sendiri. Syaratnya, aktifkan di Chrome: **View → Developer → Allow JavaScript from Apple Events**.

`cis_logbook_submit` tidak bisa memakai tab browser (upload lampiran berjalan di luar tab), jadi wajib login tersimpan untuk akun tersebut.

## Keamanan

- Semua request (termasuk redirect) hanya boleh ke `https://student.ciputra.ac.id`. URL lain ditolak.
- Session disimpan di `~/.config/cis-mcp/session.json` dengan mode 600. `.env` mode 600 dan masuk `.gitignore`.
- Password, cookie, dan token `stc` tidak pernah dicetak ke log atau output tool (output melewati filter redaksi).
- Tool tulis (`cis_book_room`, `cis_logbook_submit`, `cis_survey_fill`) selalu meminta konfirmasi lewat dialog macOS kecuali auto-approve diaktifkan. Bila dialog tidak bisa tampil (bukan macOS), permintaan dianggap ditolak.
- Test memakai fixture HTML dan transport tiruan; tidak ada request ke portal sungguhan.

## Endpoint yang dipakai

| Fitur | Endpoint |
| --- | --- |
| Login | `GET /` (token `stc` + cookie `ci_session`), `POST /front/authenticate` |
| Transkrip / jadwal | `POST /index.php/student_info/get_tab_transcript_close`, `get_tab_schedule` (parameter `reg`, `major_code`, `std_year`, `flag` dari `/student_info/academic`) |
| Ruang | `/booking/booking_list`, `/booking/get_item_type`, `/booking/getItemBarcode`, `/booking/get_slot_by_barcode`, `/booking/get_booking_filter`, `/booking/check_booking` |
| Kirim booking | `POST /index.php/booking/submit_booking` (`data_booking[...]`, `stc`, `flagSubmit=W`) |
| Booking saya | `/booking_history/data`, `/booking_history/get_approval_history` |
| Survey | `/index.php/survey/index`, `/survey/index/<id>` |
| Logbook | `/student_assistant/logbook`, `get_pertemuan`, `check_everything`, `upload_file/<id>` (multipart `_inp_point_url`), lalu `POST /student_assistant/logbook` |

## Struktur kode

| File | Isi |
| --- | --- |
| `src/index.ts` | Server MCP `cis` (stdio). |
| `src/tools.ts` | `cis_login`, `cis_status`, transkrip + IPK, jadwal. |
| `src/booking.ts`, `src/logbook.ts`, `src/survey.ts` | Tool booking, logbook, survey. |
| `src/auth.ts`, `src/session.ts` | Login dan session tersimpan. |
| `src/chrome-tab.ts` | Request ke portal: session tersimpan → login ulang → tab Chrome. |
| `src/url.ts`, `src/redact.ts` | Batas host + redirect, dan filter rahasia. |
| `src/cli/` | `pnpm signin` / `pnpm signout`. |

## Belum diverifikasi di portal asli

- Fallback osascript di Chrome sungguhan.
- Pengiriman booking, logbook, dan survey belum pernah dijalankan dari server ini. Jalankan `dryRun: true` dulu.
