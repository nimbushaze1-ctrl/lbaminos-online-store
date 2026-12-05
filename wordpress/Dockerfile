# LB Aminos on WordPress + WooCommerce, for Railway.
FROM wordpress:php8.3-apache

RUN apt-get update && apt-get install -y --no-install-recommends unzip less default-mysql-client && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /usr/local/bin/wp https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar && chmod +x /usr/local/bin/wp \
 && curl -fsSL -o /tmp/wc.zip https://downloads.wordpress.org/plugin/woocommerce.11.3.1.zip \
 && unzip -q /tmp/wc.zip -d /usr/src/wordpress/wp-content/plugins/ && rm /tmp/wc.zip

COPY lb-aminos /usr/src/wordpress/wp-content/themes/lb-aminos
COPY lb-aminos-store /usr/src/wordpress/wp-content/plugins/lb-aminos-store
COPY docker/mu-plugins /usr/src/wordpress/wp-content/mu-plugins
COPY docker/lba-boot.sh /usr/local/bin/lba-boot.sh
COPY docker/proxy-redirects.conf /etc/apache2/conf-available/proxy-redirects.conf
COPY docker/uploads.ini /usr/local/etc/php/conf.d/uploads.ini
RUN a2dismod -f mpm_event mpm_worker >/dev/null 2>&1; a2enmod mpm_prefork rewrite >/dev/null \
 && sed -i 's#</VirtualHost>#\tInclude conf-available/proxy-redirects.conf\n</VirtualHost>#' /etc/apache2/sites-available/000-default.conf \
 && chmod +x /usr/local/bin/lba-boot.sh && chown -R www-data:www-data /usr/src/wordpress/wp-content \
 && sed -i 's/^Listen 80$/Listen ${PORT}/' /etc/apache2/ports.conf \
 && sed -i 's/<VirtualHost \*:80>/<VirtualHost *:${PORT}>/' /etc/apache2/sites-available/000-default.conf

ENV PORT=8080
ENTRYPOINT ["/usr/local/bin/lba-boot.sh"]
CMD ["apache2-foreground"]
