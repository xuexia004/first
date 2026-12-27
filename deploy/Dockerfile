# Build the stand-alone page first with npm run build:demo.
FROM nginx:stable-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
COPY --chmod=0444 deploy/nginx.conf /etc/nginx/nginx.conf
COPY --chmod=0444 showcase/index.html /srv/index.html
USER nginx
EXPOSE 3100
HEALTHCHECK --interval=15s --timeout=3s --start-period=2s CMD wget -Y off -q --spider http://127.0.0.1:3100/ || exit 1
ENTRYPOINT ["nginx", "-g", "daemon off;"]
