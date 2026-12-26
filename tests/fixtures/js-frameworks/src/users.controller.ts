import { Controller, Get, Post, Delete, All } from '@nestjs/common';
import { findUser } from './service';

@Controller('users')
export class UsersController {
  @Get()
  list() {
    return findUser('all');
  }

  @Get(':id')
  one() {
    return findUser('one');
  }

  @Post()
  create() {
    return findUser('new');
  }

  @Delete(':id/posts')
  removePosts() {
    return findUser('x');
  }

  @All('ping')
  ping() {
    return 'pong';
  }

  notARoute() {
    return 1;
  }
}

@Controller()
export class RootController {
  @Get('health')
  health() {
    return 'ok';
  }
}
