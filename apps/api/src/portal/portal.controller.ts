import { Body, Controller, Get, Headers, HttpCode, Ip, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { Response } from 'express';
import { OnlyIn, Public } from '../auth/auth.decorators';
import { PortalService } from './portal.service';

class CodeRequestDto {
  @IsString() @Length(2, 63) lab: string;
  @IsString() @Length(5, 200) contact: string;
}

class SignInDto extends CodeRequestDto {
  @Matches(/^\d{6}$/) code: string;
}

class BookingDto {
  @IsUUID() patient_id: string;
  @IsISO8601() starts_at: string;
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) tests: string[];
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

class PreferencesDto {
  @IsIn(['en', 'ur']) language: string;
  @IsArray() @IsIn(['sms', 'whatsapp', 'email'], { each: true }) opt_out: string[];
}

/**
 * The patient portal (cloud). Staff authentication does not apply here: every
 * route is public to the staff guard and checks its own `Portal` session.
 */
@Controller('portal')
@OnlyIn('cloud')
@Public()
export class PortalController {
  constructor(private readonly portal: PortalService) {}

  @Post('codes')
  @HttpCode(202)
  requestCode(@Body() dto: CodeRequestDto, @Ip() ip: string) {
    return this.portal.requestCode(dto.lab, dto.contact, ip);
  }

  @Post('sessions')
  signIn(@Body() dto: SignInDto, @Ip() ip: string) {
    return this.portal.signIn(dto.lab, dto.contact, dto.code, ip);
  }

  @Post('sessions/end')
  @HttpCode(204)
  async signOut(@Headers('authorization') auth?: string) {
    await this.portal.signOut(await this.portal.authenticate(auth));
  }

  @Get('me')
  async me(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.portal.me(await this.portal.authenticate(auth));
  }

  @Get('orders')
  async orders(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.portal.orders(await this.portal.authenticate(auth));
  }

  @Get('invoices')
  async invoices(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.portal.invoices(await this.portal.authenticate(auth));
  }

  @Post('reports/:id/link')
  async reportLink(@Headers('authorization') auth: string | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.portal.reportLink(await this.portal.authenticate(auth), id);
  }

  /** POR-003: the link itself is the credential, a random 128-bit token. */
  @Get('files/:token')
  async file(@Param('token') token: string, @Res() res: Response) {
    const f = await this.portal.reportFile(token);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${f.name.replace(/[^\w.-]/g, '_')}"`);
    noStore(res);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.end(f.pdf);
  }

  @Get('availability')
  async availability(@Headers('authorization') auth: string | undefined, @Query('patient_id', ParseUUIDPipe) patientId: string, @Query('date') date: string) {
    return this.portal.availability(await this.portal.authenticate(auth), patientId, date);
  }

  @Get('tests')
  async tests(@Headers('authorization') auth: string | undefined) {
    return this.portal.tests(await this.portal.authenticate(auth));
  }

  @Get('bookings')
  async bookings(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.portal.bookings(await this.portal.authenticate(auth));
  }

  @Post('bookings')
  async book(@Headers('authorization') auth: string | undefined, @Body() dto: BookingDto) {
    return this.portal.book(await this.portal.authenticate(auth), dto);
  }

  @Get('preferences')
  async preferences(@Headers('authorization') auth: string | undefined) {
    return this.portal.preferences(await this.portal.authenticate(auth));
  }

  @Put('preferences/:patientId')
  async setPreferences(@Headers('authorization') auth: string | undefined, @Param('patientId', ParseUUIDPipe) patientId: string, @Body() dto: PreferencesDto) {
    return this.portal.setPreferences(await this.portal.authenticate(auth), patientId, dto);
  }
}

const noStore = (res: Response) => res.setHeader('Cache-Control', 'private, no-store');
