# Optional custom domain (var.custom_domain): an HTTPS certificate and a DNS record for the site.
# With custom_domain unset, nothing here is created and the site uses its cloudfront.net address.
#
# The Route 53 public hosted zone must already exist, and the domain's registrar must already
# point at that zone's name servers. Otherwise certificate validation waits and then times out.
locals {
  custom_domain_count = var.custom_domain == null ? 0 : 1
  # band.example.com -> example.com
  dns_zone_name = var.custom_domain == null ? null : join(".", slice(split(".", var.custom_domain), 1, length(split(".", var.custom_domain))))
}

data "aws_route53_zone" "site" {
  count        = local.custom_domain_count
  name         = local.dns_zone_name
  private_zone = false
}

resource "aws_acm_certificate" "site" {
  count    = local.custom_domain_count
  provider = aws.us_east_1 # CloudFront only accepts certificates from us-east-1

  domain_name       = var.custom_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# Proves to ACM that we control the domain. Keep it: ACM re-checks it to renew the certificate.
resource "aws_route53_record" "cert_validation" {
  count = local.custom_domain_count

  zone_id = data.aws_route53_zone.site[0].zone_id
  name    = tolist(aws_acm_certificate.site[0].domain_validation_options)[0].resource_record_name
  type    = tolist(aws_acm_certificate.site[0].domain_validation_options)[0].resource_record_type
  records = [tolist(aws_acm_certificate.site[0].domain_validation_options)[0].resource_record_value]
  ttl     = 300
}

# Waits until the certificate is issued. CloudFront rejects one that is still pending.
resource "aws_acm_certificate_validation" "site" {
  count    = local.custom_domain_count
  provider = aws.us_east_1

  certificate_arn         = aws_acm_certificate.site[0].arn
  validation_record_fqdns = [aws_route53_record.cert_validation[0].fqdn]

  timeouts {
    create = "30m"
  }
}

# A only: the distribution doesn't have IPv6 enabled, so an AAAA alias would resolve to nothing.
resource "aws_route53_record" "site" {
  count = local.custom_domain_count

  zone_id = data.aws_route53_zone.site[0].zone_id
  name    = var.custom_domain
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}
