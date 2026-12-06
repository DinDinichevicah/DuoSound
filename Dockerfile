FROM nginx:alpine
COPY index.html /usr/share/nginx/html/index.html
COPY youtube.html /usr/share/nginx/html/youtube.html
COPY forest3d.html /usr/share/nginx/html/forest3d.html
EXPOSE 80
