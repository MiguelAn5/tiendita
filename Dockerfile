FROM php:8.2-apache

# Instalar certificados CA (para conexiones MySQL SSL en la nube) y extensión PDO MySQL
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && docker-php-ext-install pdo pdo_mysql \
    && a2enmod rewrite headers \
    && rm -rf /var/lib/apt/lists/*

# Configuración PHP de producción
RUN { \
      echo "display_errors = Off"; \
      echo "display_startup_errors = Off"; \
      echo "log_errors = On"; \
      echo "expose_php = Off"; \
      echo "date.timezone = America/Mexico_City"; \
    } > /usr/local/etc/php/conf.d/tiendita.ini

# Permitir .htaccess y desactivar listado de directorios
RUN sed -i '/<Directory \/var\/www\/>/,/<\/Directory>/ s/AllowOverride None/AllowOverride All/' /etc/apache2/apache2.conf \
    && echo "ServerTokens Prod\nServerSignature Off" >> /etc/apache2/apache2.conf

WORKDIR /var/www/html
COPY . /var/www/html/

RUN chown -R www-data:www-data /var/www/html

EXPOSE 10000

# Ajustar dinámicamente el puerto que inyecta Render en $PORT (por defecto 10000)
CMD ["sh", "-c", "PORT=${PORT:-10000}; sed -i \"s/Listen 80/Listen ${PORT}/g\" /etc/apache2/ports.conf && sed -i \"s/:80/:${PORT}/g\" /etc/apache2/sites-available/000-default.conf && exec apache2-foreground"]
