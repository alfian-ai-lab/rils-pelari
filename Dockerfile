# Pelari fungsi belakang Rils. Sama untuk semua aplikasi; kode fungsi diambil saat mulai.
FROM node:22-alpine
WORKDIR /aplikasi
COPY pelari.mjs ./
COPY fungsi ./fungsi
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "--max-old-space-size=160", "pelari.mjs"]
