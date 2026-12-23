# rils-pelari

Pelari fungsi belakang untuk aplikasi di [Rils](https://rils.id).

Memuat tiap berkas di folder `fungsi/` sebagai satu fungsi bergaya web
(`export default async function (permintaan) { return new Response("ok") }`) dan menjawabnya di
`/fungsi/<nama>`. Tanpa pustaka luar. Sumbernya dipelihara di repo Rils; repo ini salinannya.
