FROM nginx:alpine
COPY index.html /usr/share/nginx/html/index.html
COPY forest3d.html /usr/share/nginx/html/forest3d.html
EXPOSE 80
